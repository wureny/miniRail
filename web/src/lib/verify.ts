// Read-only checks shared by the website and npm run verify. No wallet or .env.
import {
  createPublicClient, decodeFunctionData, fallback, http, isAddressEqual, keccak256,
  parseEventLogs, recoverTypedDataAddress, type Hex,
} from "viem";
import { sepolia } from "viem/chains";
import { agentWalletAbi, paymentChannelAbi, railUsdAbi } from "../generated/abis";
import { deployments } from "../generated/deployments";
import { voucherDomain, voucherTypes } from "../generated/voucher";
import recording from "../../../docs/experiments/channel-1.json";
import txs from "../../../docs/experiments/transactions.json";

export { recording, txs };
const d = deployments[sepolia.id];
const rpc = createPublicClient({
  chain: sepolia,
  transport: fallback(["https://sepolia.drpc.org", "https://ethereum-sepolia-rpc.publicnode.com",
    "https://1rpc.io/sepolia"].map(url => http(url, { timeout: 4500, retryCount: 0 })), { retryCount: 0 }),
});

export class EvidenceMismatch extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new EvidenceMismatch(message);
}

export function checkLog(run = recording) {
  check(run.chainId === sepolia.id && run.channelId === "1", "Wrong recorded channel");
  check(run.calls.length === 100 && run.price === "10000" && run.deposit === "1000000", "Unexpected run parameters");
  run.calls.forEach(({ n, t, cumulativeAmount }, i) => {
    check(n === i + 1 && Number.isSafeInteger(t) && t >= (run.calls[i - 1]?.t ?? 0)
      && cumulativeAmount === String(n * Number(run.price)), "Invalid merchant record at row " + (i + 1));
  });
}

async function receipt(id: keyof typeof txs, success: boolean) {
  const hash = txs[id] as Hex;
  const r = await rpc.getTransactionReceipt({ hash });
  check(r.transactionHash === hash && r.status === (success ? "success" : "reverted")
    && r.to && isAddressEqual(r.to, id === "settle" ? d.paymentChannel : d.agentWallet), "Unexpected receipt for " + id);
  return r;
}

export async function verifyRun() {
  checkLog();
  const [open, settle, tx] = await Promise.all([
    receipt("open", true), receipt("settle", true), rpc.getTransaction({ hash: txs.settle as Hex }),
  ]);
  const [opened] = parseEventLogs({ abi: paymentChannelAbi, eventName: "ChannelOpened",
    logs: open.logs.filter(l => isAddressEqual(l.address, d.paymentChannel)) });
  const [paid] = parseEventLogs({ abi: paymentChannelAbi, eventName: "Settled",
    logs: settle.logs.filter(l => isAddressEqual(l.address, d.paymentChannel)) });
  const id = BigInt(recording.channelId);
  const amount = BigInt(recording.calls.at(-1)!.cumulativeAmount);
  check(opened && open.blockNumber < settle.blockNumber && opened.args.channelId === id
    && opened.args.deposit === amount && isAddressEqual(opened.args.payer, d.agentWallet)
    && isAddressEqual(opened.args.merchant, d.merchant) && isAddressEqual(opened.args.signer, d.agent),
    "Opening event does not match the log");
  check(paid && paid.args.channelId === id && paid.args.amount === amount
    && paid.args.cumulativeAmount === amount && isAddressEqual(paid.args.merchant, d.merchant),
    "Settlement event does not match the log");
  const transfers = parseEventLogs({ abi: railUsdAbi, eventName: "Transfer",
    logs: settle.logs.filter(l => isAddressEqual(l.address, d.railUSD)) });
  check(transfers.some(({args}) => isAddressEqual(args.from, d.paymentChannel)
    && isAddressEqual(args.to, d.merchant) && args.value === amount), "Missing merchant transfer");
  const decoded = decodeFunctionData({ abi: paymentChannelAbi, data: tx.input });
  check(decoded.functionName === "settle" && decoded.args[0] === id && decoded.args[1] === amount
    && keccak256(decoded.args[2]) === recording.signatureHash, "Final voucher differs from the merchant record");
  const signer = await recoverTypedDataAddress({
    domain: voucherDomain(sepolia.id, d.paymentChannel), types: voucherTypes, primaryType: "Voucher",
    message: { channelId: id, cumulativeAmount: amount }, signature: decoded.args[2],
  });
  check(isAddressEqual(signer, opened.args.signer), "Wrong voucher signer");
  return "100 log entries checked. Both receipts, the final signature and the 1.00 RUSD transfer match.";
}

export async function verifyRules() {
  const [over, pause, pay, request, payment] = await Promise.all([
    receipt("overspend", false), receipt("pause", true), receipt("pausedPay", false),
    rpc.getTransaction({ hash: txs.overspend as Hex }), rpc.getTransaction({ hash: txs.pausedPay as Hex }),
  ]);
  const [paused] = parseEventLogs({ abi: agentWalletAbi, eventName: "Paused",
    logs: pause.logs.filter(l => isAddressEqual(l.address, d.agentWallet)) });
  const rejected = decodeFunctionData({ abi: agentWalletAbi, data: request.input });
  const afterPause = decodeFunctionData({ abi: agentWalletAbi, data: payment.input });
  check(isAddressEqual(over.from, d.agent) && rejected.functionName === "openChannel"
    && rejected.args[1] === 5_000_000n && isAddressEqual(rejected.args[0], d.merchant),
    "Wrong rejected channel request");
  check(paused && isAddressEqual(paused.args.by, d.owner) && over.blockNumber < pause.blockNumber
    && pause.blockNumber < pay.blockNumber && isAddressEqual(pay.from, d.agent)
    && afterPause.functionName === "pay" && isAddressEqual(afterPause.args[0], d.merchant),
    "Unexpected pause or payment");
  return "Three receipts checked. The 5 RUSD request reverted, the owner paused, then the agent’s payment reverted.";
}
