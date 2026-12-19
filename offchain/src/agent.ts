// The agent: plain code that buys API calls with payment-channel vouchers.
//
//   npm run agent -- run [--calls 100] [--deposit 1] [--delay 0]   paid API calls over a channel
//   npm run agent -- overspend [--amount X]    try to lock more than the daily budget allows
//   npm run agent -- pay [--amount 0.01]       one direct on-chain payment through the wallet
//   npm run agent -- status                    wallet rules, balances and channels
//   npm run agent -- settle [--close]          (merchant side) redeem the newest vouchers
//   npm run agent -- bench [--n 3]             measure real gas: per-call payments vs. a channel
//
// The agent key can only call AgentWallet.openChannel / pay. Every limit is enforced on-chain.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  formatEther,
  formatUnits,
  parseEventLogs,
  parseSignature,
  parseUnits,
  toHex,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  DECIMALS,
  chain,
  deployment,
  keyFor,
  merchantUrl,
  network,
  publicClient,
  repoRoot,
  requireKey,
  transport,
  txLink,
} from "./config.js";
import { agentWalletAbi, paymentChannelAbi, railUsdAbi } from "./generated/abis.js";
import {
  SCHEME,
  X402_VERSION,
  encodeHeader,
  voucherDomain,
  voucherTypes,
  type PaymentPayload,
  type PaymentRequiredBody,
} from "./protocol.js";

// ---------------------------------------------------------------- small helpers

const [, , command = "help", ...argv] = process.argv;

function opt(name: string, fallback: string): string {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const flag = (name: string) => argv.includes(`--${name}`);

const rusd = (v: bigint) => `${formatUnits(v, DECIMALS)} RUSD`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const c = {
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

// Wallet ABI plus the custom errors of the contracts it calls, so reverts decode by name.
const errorsOnly = [...paymentChannelAbi, ...railUsdAbi].filter((x) => x.type === "error");
const walletAbi = [...agentWalletAbi, ...errorsOnly] as unknown as typeof agentWalletAbi;

/** Turn a revert into a sentence a human can read. */
function explain(err: unknown): string {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? revert.reason ?? "unknown error";
      const args = (revert.data?.args ?? []) as readonly unknown[];
      if (name === "DailyBudgetExceeded") {
        return `DailyBudgetExceeded: asked for ${rusd(args[0] as bigint)}, only ${rusd(args[1] as bigint)} left today`;
      }
      if (name === "MerchantCapExceeded") {
        return `MerchantCapExceeded: asked for ${rusd(args[1] as bigint)}, only ${rusd(args[2] as bigint)} left for this merchant today`;
      }
      if (name === "WalletPaused") return "WalletPaused: the owner has paused this wallet";
      if (name === "MerchantNotAllowed") return `MerchantNotAllowed: ${args[0]} is not on the allowlist`;
      return `${name}(${args.map(String).join(", ")})`;
    }
    return err.shortMessage;
  }
  return err instanceof Error ? err.message : String(err);
}

const agentAccount = () => privateKeyToAccount(requireKey("agent"));
const walletClientFor = (key: Hex) =>
  createWalletClient({ account: privateKeyToAccount(key), chain, transport: transport() });

const wallet = { address: deployment.agentWallet, abi: walletAbi } as const;
const channels = { address: deployment.paymentChannel, abi: paymentChannelAbi } as const;
const token = { address: deployment.railUSD, abi: railUsdAbi } as const;

// ---------------------------------------------------------------- local state

type LocalChannel = { deposit: string; cumulative: string; expiresAt: number; openTx: Hex };
type AgentState = { channels: Record<string, LocalChannel> };

const dataDir = path.join(repoRoot, "offchain", "data");
const stateFile = path.join(dataDir, `agent-${chain.id}-${deployment.paymentChannel.toLowerCase()}.json`);
mkdirSync(dataDir, { recursive: true });
const state: AgentState = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { channels: {} };
const saveState = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));

// ---------------------------------------------------------------- on-chain actions

type TxReport = { label: string; hash: Hex; gasUsed: bigint; ok: boolean };
const txs: TxReport[] = [];

async function readRules() {
  const [paused, remainingToday, merchantRemaining, balance, dailyBudget, spentToday] = await Promise.all([
    publicClient.readContract({ ...wallet, functionName: "paused" }),
    publicClient.readContract({ ...wallet, functionName: "remainingToday" }),
    publicClient.readContract({ ...wallet, functionName: "merchantRemainingToday", args: [deployment.merchant] }),
    publicClient.readContract({ ...wallet, functionName: "balance" }),
    publicClient.readContract({ ...wallet, functionName: "dailyBudget" }),
    publicClient.readContract({ ...wallet, functionName: "spentToday" }),
  ]);
  return { paused, remainingToday, merchantRemaining, balance, dailyBudget, spentToday };
}

/**
 * Send a wallet transaction even if it is going to revert, so the rejection is visible
 * on the block explorer. The reason is decoded first with a free simulation.
 */
async function sendEvenIfReverting(
  label: string,
  functionName: "openChannel" | "pay",
  args: readonly [`0x${string}`, bigint, bigint] | readonly [`0x${string}`, bigint],
) {
  const account = agentAccount();
  let reason: string | null = null;
  try {
    await publicClient.simulateContract({ ...wallet, functionName, args, account } as never);
  } catch (err) {
    reason = explain(err);
  }

  const client = walletClientFor(requireKey("agent"));
  const hash = await client.writeContract({ ...wallet, functionName, args, gas: 500_000n } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  const ok = receipt.status === "success";
  txs.push({ label, hash, gasUsed: receipt.gasUsed, ok });

  if (ok) {
    console.log(c.green(`  ✓ ${label} succeeded`), c.dim(`gas ${receipt.gasUsed}`));
  } else {
    console.log(c.red(`  ✗ ${label} REJECTED by the contract`));
    console.log(c.red(`    ${reason ?? "reverted"}`));
  }
  console.log(c.dim(`    ${txLink(hash)}`));
  return { ok, receipt, reason };
}

async function openChannel(deposit: bigint, duration: bigint) {
  const client = walletClientFor(requireKey("agent"));
  const hash = await client.writeContract({
    ...wallet,
    functionName: "openChannel",
    args: [deployment.merchant, deposit, duration],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`openChannel reverted: ${txLink(hash)}`);
  const [opened] = parseEventLogs({ abi: paymentChannelAbi, logs: receipt.logs, eventName: "ChannelOpened" });
  const id = opened.args.channelId.toString();
  state.channels[id] = {
    deposit: deposit.toString(),
    cumulative: "0",
    expiresAt: Number(opened.args.expiresAt),
    openTx: hash,
  };
  saveState();
  txs.push({ label: `open channel #${id}`, hash, gasUsed: receipt.gasUsed, ok: true });
  console.log(
    c.yellow(`  ⛓  on-chain tx: opened channel #${id} with ${rusd(deposit)} locked`),
    c.dim(`gas ${receipt.gasUsed}`),
  );
  console.log(c.dim(`     ${txLink(hash)}`));
  return id;
}

/** Find a channel with room for one more payment, or open a new one within the budget. */
async function ensureChannel(
  price: bigint,
  wantDeposit: bigint,
  duration: bigint,
): Promise<{ id: string } | { stop: string }> {
  const now = Math.floor(Date.now() / 1000);
  const ids = Object.keys(state.channels).sort((a, b) => Number(b) - Number(a));
  for (const id of ids) {
    const local = state.channels[id];
    if (BigInt(local.cumulative) + price > BigInt(local.deposit)) continue;
    if (local.expiresAt - now < 600) continue;
    const onChain = await publicClient.readContract({ ...channels, functionName: "getChannel", args: [BigInt(id)] });
    if (onChain.closed) {
      delete state.channels[id];
      saveState();
      continue;
    }
    return { id };
  }

  const rules = await readRules();
  if (rules.paused) return { stop: "the wallet is paused by its owner" };
  const room = [rules.remainingToday, rules.merchantRemaining, rules.balance].reduce((a, b) => (a < b ? a : b));
  if (room < price) {
    return {
      stop:
        `budget is used up: ${rusd(rules.remainingToday)} left today, ` +
        `${rusd(rules.merchantRemaining)} left for this merchant, ${rusd(rules.balance)} in the wallet`,
    };
  }
  let deposit = wantDeposit;
  if (deposit > room) {
    deposit = room;
    console.log(c.yellow(`  budget is running low: opening a smaller channel of ${rusd(deposit)}`));
  }
  try {
    return { id: await openChannel(deposit, duration) };
  } catch (err) {
    return { stop: explain(err) };
  }
}

// ---------------------------------------------------------------- commands

async function run() {
  const calls = Number(opt("calls", "100"));
  const wantDeposit = parseUnits(opt("deposit", "1"), DECIMALS);
  const delay = Number(opt("delay", "0"));
  const duration = BigInt(opt("duration", "3600"));
  const maxPrice = parseUnits(opt("max-price", "0.05"), DECIMALS);
  const url = `${merchantUrl}/api/quote?symbol=${opt("symbol", "ETH")}`;
  const account = agentAccount();

  console.log(c.bold(`\nMiniRail agent  ${account.address}  on ${network}`));
  console.log(`wallet ${deployment.agentWallet}   merchant API ${merchantUrl}\n`);

  // Step 1: ask without paying. The merchant answers 402 and says what it accepts.
  const first = await fetch(url);
  if (first.status !== 402) throw new Error(`expected HTTP 402 from the merchant, got ${first.status}`);
  const offer = ((await first.json()) as PaymentRequiredBody).accepts.find((a) => a.scheme === SCHEME);
  if (!offer) throw new Error(`merchant does not accept the ${SCHEME} scheme`);
  if (offer.chainId !== chain.id || offer.extra.channelContract.toLowerCase() !== deployment.paymentChannel.toLowerCase()) {
    throw new Error("merchant is on a different chain or channel contract");
  }
  const price = BigInt(offer.maxAmountRequired);
  if (price > maxPrice) throw new Error(`price ${rusd(price)} is above my limit of ${rusd(maxPrice)}`);
  console.log(`GET ${url}`);
  console.log(c.yellow(`  ← 402 Payment Required: ${rusd(price)} per call, scheme "${SCHEME}"\n`));

  const domain = voucherDomain(chain.id, deployment.paymentChannel);
  let done = 0;
  let paid = 0n;
  let stopReason: string | null = null;

  for (let i = 1; i <= calls; i++) {
    const ch = await ensureChannel(price, wantDeposit, duration);
    if ("stop" in ch) {
      stopReason = ch.stop;
      break;
    }
    const local = state.channels[ch.id];
    const previous = BigInt(local.cumulative);
    const cumulative = previous + price;

    // Step 2: sign a voucher for the new running total. No transaction, no gas.
    const signature = await account.signTypedData({
      domain,
      types: voucherTypes,
      primaryType: "Voucher",
      message: { channelId: BigInt(ch.id), cumulativeAmount: cumulative },
    });
    local.cumulative = cumulative.toString();
    saveState();

    const payment: PaymentPayload = {
      x402Version: X402_VERSION,
      scheme: SCHEME,
      network,
      payload: { channelId: ch.id, cumulativeAmount: cumulative.toString(), signature },
    };

    // Step 3: repeat the request with the voucher attached.
    const res = await fetch(url, { headers: { "X-PAYMENT": encodeHeader(payment) } });
    if (res.status === 200) {
      const data = (await res.json()) as { symbol: string; price: number };
      done++;
      paid += price;
      console.log(
        `  #${String(i).padStart(3, "0")} ${c.green("200 OK")}  ${data.symbol} $${data.price}  ` +
          c.dim(`voucher: channel #${ch.id} total ${formatUnits(cumulative, DECIMALS)} / ${formatUnits(BigInt(local.deposit), DECIMALS)}`),
      );
    } else {
      // The merchant refused this voucher, so it does not count.
      local.cumulative = previous.toString();
      saveState();
      const body = (await res.json().catch(() => ({}))) as Partial<PaymentRequiredBody>;
      stopReason = `merchant answered ${res.status}: ${body.error ?? "no reason given"}`;
      console.log(`  #${String(i).padStart(3, "0")} ${c.red(`${res.status} REFUSED`)}  ${body.error ?? ""}`);
      break;
    }
    if (delay) await sleep(delay);
  }

  console.log(c.bold("\nSummary"));
  console.log(`  paid API calls        ${done}`);
  console.log(`  paid in vouchers      ${rusd(paid)}`);
  console.log(`  on-chain transactions ${txs.length}  ${c.dim("(the merchant adds 1 when it settles)")}`);
  for (const t of txs) console.log(c.dim(`    ${t.label}: gas ${t.gasUsed}  ${txLink(t.hash)}`));
  if (stopReason) console.log(c.red(`  stopped early: ${stopReason}`));
  console.log("");
}

async function overspend() {
  const rules = await readRules();
  const extra = parseUnits("1", DECIMALS);
  const amount = flag("amount") ? parseUnits(opt("amount", "0"), DECIMALS) : rules.remainingToday + extra;

  console.log(c.bold("\nAgent tries to overspend"));
  console.log(`  daily budget ${rusd(rules.dailyBudget)}, spent today ${rusd(rules.spentToday)}, left ${rusd(rules.remainingToday)}`);
  console.log(`  agent asks to lock ${rusd(amount)} in a new channel...\n`);
  await sendEvenIfReverting(`openChannel(${rusd(amount)})`, "openChannel", [deployment.merchant, amount, 3600n]);
  console.log("");
}

async function pay() {
  const amount = parseUnits(opt("amount", "0.01"), DECIMALS);
  console.log(c.bold(`\nAgent pays ${rusd(amount)} directly on-chain through the wallet\n`));
  await sendEvenIfReverting(`pay(${rusd(amount)})`, "pay", [deployment.merchant, amount]);
  console.log("");
}

async function status() {
  const account = agentAccount();
  const [rules, owner, agent, merchants, eth, count] = await Promise.all([
    readRules(),
    publicClient.readContract({ ...wallet, functionName: "owner" }),
    publicClient.readContract({ ...wallet, functionName: "agent" }),
    publicClient.readContract({ ...wallet, functionName: "getMerchants" }),
    publicClient.getBalance({ address: account.address }),
    publicClient.readContract({ ...channels, functionName: "channelCount" }),
  ]);
  console.log(c.bold(`\nAgentWallet ${deployment.agentWallet} on ${network}`));
  console.log(`  owner         ${owner}`);
  console.log(`  agent key     ${agent}  ${agent === account.address ? c.green("(this key)") : c.red("(NOT this key)")}`);
  console.log(`  agent gas     ${formatEther(eth)} ETH`);
  console.log(`  status        ${rules.paused ? c.red("PAUSED") : c.green("active")}`);
  console.log(`  balance       ${rusd(rules.balance)}`);
  console.log(`  daily budget  ${rusd(rules.dailyBudget)}  spent ${rusd(rules.spentToday)}  left ${rusd(rules.remainingToday)}`);
  for (const m of merchants) {
    console.log(
      `  merchant      ${m.merchant}  ${m.allowed ? "allowed" : c.red("blocked")}  cap ${rusd(m.dailyCap)}  spent ${rusd(m.spentToday)}`,
    );
  }
  if (count > 0n) {
    const list = await publicClient.readContract({ ...channels, functionName: "getChannels", args: [1n, count] });
    list.forEach((ch, i) => {
      if (ch.payer.toLowerCase() !== deployment.agentWallet.toLowerCase()) return;
      const st = ch.closed ? "closed" : "open";
      console.log(`  channel #${i + 1}    ${st}  deposit ${rusd(ch.deposit)}  settled ${rusd(ch.settled)}`);
    });
  }
  console.log("");
}

/**
 * Key that submits settlements and relays transfers: the merchant key when that account
 * holds gas, otherwise the owner key. settle() pays the merchant whoever sends it.
 */
async function relayKey(): Promise<Hex | undefined> {
  const merchant = keyFor("merchant");
  if (merchant && (await publicClient.getBalance({ address: privateKeyToAccount(merchant).address })) > 0n) return merchant;
  return keyFor("owner") ?? merchant;
}

/** Merchant side, from the command line. The dashboard's "Settle" button does the same. */
async function settle() {
  const key = await relayKey();
  if (!key) throw new Error("set MERCHANT_PRIVATE_KEY (or DEPLOYER_PRIVATE_KEY) in .env to settle from the CLI");
  const client = walletClientFor(key);
  const isMerchant = client.account.address.toLowerCase() === deployment.merchant.toLowerCase();
  const res = await fetch(`${merchantUrl}/api/channels`);
  const { channels: held } = (await res.json()) as {
    channels: { channelId: string; cumulativeAmount: string; signature: Hex | null; calls: number }[];
  };

  console.log(c.bold("\nMerchant settles its newest vouchers\n"));
  let any = false;
  for (const record of held) {
    if (!record.signature) continue;
    const id = BigInt(record.channelId);
    const onChain = await publicClient.readContract({ ...channels, functionName: "getChannel", args: [id] });
    const cumulative = BigInt(record.cumulativeAmount);
    if (onChain.closed || cumulative <= onChain.settled) continue;
    any = true;
    const closeIt = flag("close") && isMerchant;
    const hash = await client.writeContract({
      ...channels,
      functionName: closeIt ? "close" : "settle",
      args: [id, cumulative, record.signature],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(
      c.yellow(`  ⛓  on-chain tx: ${closeIt ? "closed" : "settled"} channel #${id}: ${record.calls} calls, ${rusd(cumulative - onChain.settled)} paid to merchant`),
      c.dim(`gas ${receipt.gasUsed}`),
    );
    console.log(c.dim(`     ${txLink(hash)}`));
  }
  if (!any) console.log("  nothing to settle");
  console.log("");
}

/** Real receipts, not estimates: N per-call payments two ways, versus one channel. */
async function bench() {
  const n = Number(opt("n", "3"));
  const price = parseUnits("0.01", DECIMALS);
  const account = agentAccount();
  const agentClient = walletClientFor(requireKey("agent"));
  const facilitatorKey = await relayKey();
  if (!facilitatorKey) throw new Error("bench needs MERCHANT_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY to relay EIP-3009 transfers");
  const facilitator = walletClientFor(facilitatorKey);

  console.log(c.bold(`\nGas benchmark on ${network}: ${n} payments of ${rusd(price)} each way\n`));

  // A) x402 "exact"-style: the agent signs an EIP-3009 authorization, a relayer submits it.
  const a: bigint[] = [];
  for (let i = 0; i < n; i++) {
    const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const validBefore = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const sig = await account.signTypedData({
      domain: { name: "Rail USD", version: "1", chainId: chain.id, verifyingContract: deployment.railUSD },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: { from: account.address, to: deployment.merchant, value: price, validAfter: 0n, validBefore, nonce },
    });
    const { r, s, v } = parseSignature(sig);
    const hash = await facilitator.writeContract({
      ...token,
      functionName: "transferWithAuthorization",
      args: [account.address, deployment.merchant, price, 0n, validBefore, nonce, Number(v), r, s],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    a.push(receipt.gasUsed);
    console.log(`  A) EIP-3009 transferWithAuthorization  gas ${receipt.gasUsed}  ${c.dim(txLink(hash))}`);
  }

  // B) the wallet pays on-chain each time.
  const b: bigint[] = [];
  for (let i = 0; i < n; i++) {
    const hash = await agentClient.writeContract({ ...wallet, functionName: "pay", args: [deployment.merchant, price] });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    b.push(receipt.gasUsed);
    console.log(`  B) AgentWallet.pay                     gas ${receipt.gasUsed}  ${c.dim(txLink(hash))}`);
  }

  // C) one channel: open, sign n vouchers off-chain, settle once.
  const openHash = await agentClient.writeContract({
    ...wallet,
    functionName: "openChannel",
    args: [deployment.merchant, price * BigInt(n), 3600n],
  });
  const openReceipt = await publicClient.waitForTransactionReceipt({ hash: openHash });
  const [opened] = parseEventLogs({ abi: paymentChannelAbi, logs: openReceipt.logs, eventName: "ChannelOpened" });
  const id = opened.args.channelId;
  console.log(`  C) AgentWallet.openChannel             gas ${openReceipt.gasUsed}  ${c.dim(txLink(openHash))}`);
  const voucher = await account.signTypedData({
    domain: voucherDomain(chain.id, deployment.paymentChannel),
    types: voucherTypes,
    primaryType: "Voucher",
    message: { channelId: id, cumulativeAmount: price * BigInt(n) },
  });
  const settleHash = await facilitator.writeContract({
    ...channels,
    functionName: "settle",
    args: [id, price * BigInt(n), voucher],
  });
  const settleReceipt = await publicClient.waitForTransactionReceipt({ hash: settleHash });
  console.log(`  C) PaymentChannel.settle               gas ${settleReceipt.gasUsed}  ${c.dim(txLink(settleHash))}`);

  const avg = (xs: bigint[]) => xs.reduce((x, y) => x + y, 0n) / BigInt(xs.length);
  const perA = avg(a);
  const perB = avg(b);
  const channelTotal = openReceipt.gasUsed + settleReceipt.gasUsed;
  const pct = (per: bigint) => (100 - Number((channelTotal * 10000n) / (per * 100n)) / 100).toFixed(1);

  console.log(c.bold("\n  Projected to 100 calls"));
  console.log(`  A) EIP-3009 per call   100 txs   ${perA * 100n} gas   (${perA} each)`);
  console.log(`  B) wallet.pay per call 100 txs   ${perB * 100n} gas   (${perB} each)`);
  console.log(`  C) MiniRail channel      2 txs   ${channelTotal} gas   (open ${openReceipt.gasUsed} + settle ${settleReceipt.gasUsed})`);
  console.log(c.green(`  channel saves ${pct(perA)}% vs A and ${pct(perB)}% vs B`));
  console.log(`  break-even: the channel wins after ${channelTotal / perA + 1n} calls\n`);

  const out = path.join(repoRoot, "docs", `gas-${network}.json`);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(
    out,
    JSON.stringify(
      {
        network,
        chainId: chain.id,
        measuredAt: new Date().toISOString(),
        samples: n,
        eip3009PerCall: perA.toString(),
        walletPayPerCall: perB.toString(),
        channelOpen: openReceipt.gasUsed.toString(),
        channelSettle: settleReceipt.gasUsed.toString(),
        txs: { open: openHash, settle: settleHash },
      },
      null,
      2,
    ) + "\n",
  );
  console.log(c.dim(`  saved to docs/gas-${network}.json\n`));
}

const commands: Record<string, () => Promise<void>> = { run, overspend, pay, status, settle, bench };

if (!commands[command]) {
  console.log("usage: npm run agent -- <run|overspend|pay|status|settle|bench> [options]");
  process.exit(command === "help" ? 0 : 1);
}
commands[command]().catch((err) => {
  console.error(c.red(`\n${explain(err)}\n`));
  process.exit(1);
});
