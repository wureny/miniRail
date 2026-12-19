// Merchant API: a paid HTTP endpoint that answers 402 Payment Required until the
// request carries a valid payment-channel voucher.
//
// The merchant never sends a transaction while serving requests. It only keeps the newest
// voucher per channel; the dashboard (or `npm run agent -- settle`) redeems it on-chain later.
//
// This file is the whole API. Where the vouchers are kept is up to the caller:
// merchant.ts keeps them in a local file, vercel.ts in a hosted object store.
import { Hono } from "hono";
import { cors } from "hono/cors";
import { isAddressEqual, parseUnits, verifyTypedData, type Address, type Hex } from "viem";
import { DECIMALS, chain, deployment, network, publicClient } from "./config.js";
import { agentWalletAbi, paymentChannelAbi } from "./generated/abis.js";
import {
  SCHEME,
  X402_VERSION,
  decodeHeader,
  encodeHeader,
  voucherDomain,
  voucherTypes,
  type PaymentPayload,
  type PaymentRequiredBody,
  type PaymentRequirements,
} from "./protocol.js";

const PRICE = parseUnits(process.env.PRICE_RUSD ?? "0.01", DECIMALS);
const MIN_SECONDS_TO_EXPIRY = 300;


const MERCHANT = deployment.merchant;

// ---------------------------------------------------------------- state

export type ChannelRecord = {
  channelId: string;
  payer: Address;
  signer: Address;
  deposit: string;
  expiresAt: number;
  /** Newest voucher we hold. This is all the merchant needs to get paid. */
  cumulativeAmount: string;
  signature: Hex | null;
  calls: number;
  firstCallAt: number;
  lastCallAt: number;
};

export type CallEvent = { t: number; channelId: string; n: number; cumulativeAmount: string };
export type Rejection = { t: number; reason: string; channelId?: string };

export type State = { channels: Record<string, ChannelRecord>; recent: CallEvent[]; rejections: Rejection[] };

export type Store = {
  /** Returns the saved state, or null when nothing has been saved yet. */
  load(): Promise<State | null>;
  /** Called after the state changed. May return before the write finishes. */
  save(state: State): void;
};

/** Name under which a store should keep this deployment's vouchers. */
export const stateName = `merchant-${chain.id}-${deployment.paymentChannel.toLowerCase()}.json`;

export function createMerchantApp(store: Store) {
  let state: State = { channels: {}, recent: [], rejections: [] };
  let loading: Promise<void> | null = null;
  /** Reads the saved state once per process. A failed read is retried on the next request. */
  function ready(): Promise<void> {
    loading ??= store.load().then(
      (saved) => {
        if (saved) state = saved;
      },
      (err) => {
        loading = null;
        throw err;
      },
    );
    return loading;
  }
  const save = () => store.save(state);

  // Both reads use the latest block. A cached result can serve requests after
  // a close or pause has already been confirmed.
  async function isPayerPaused(payer: Address): Promise<boolean> {
    try {
      return await publicClient.readContract({ address: payer, abi: agentWalletAbi, functionName: "paused" });
    } catch (err) {
      // Our wallet always implements paused(). If the RPC fails, return 503.
      if (isAddressEqual(payer, deployment.agentWallet)) throw err;
      return false; // Other payers can be plain accounts.
    }
  }

  // ---------------------------------------------------------------- payment check

  function requirements(resource: string): PaymentRequirements {
    return {
      scheme: SCHEME,
      network,
      chainId: chain.id,
      maxAmountRequired: PRICE.toString(),
      resource,
      description: "One market quote. Pay with a MiniRail payment-channel voucher.",
      payTo: MERCHANT,
      asset: deployment.railUSD,
      extra: { channelContract: deployment.paymentChannel, minSecondsToExpiry: MIN_SECONDS_TO_EXPIRY },
    };
  }

  type Verdict = { ok: true; record: ChannelRecord } | { ok: false; reason: string; channelId?: string };

  async function checkPayment(header: string): Promise<Verdict> {
    let payment: PaymentPayload;
    try {
      payment = decodeHeader<PaymentPayload>(header);
    } catch {
      return { ok: false, reason: "X-PAYMENT header is not valid base64 JSON" };
    }
    if (payment.scheme !== SCHEME) return { ok: false, reason: `unsupported scheme "${payment.scheme}"` };

    let channelId: bigint, cumulative: bigint;
    try {
      channelId = BigInt(payment.payload.channelId);
      cumulative = BigInt(payment.payload.cumulativeAmount);
    } catch {
      return { ok: false, reason: "malformed payment payload" };
    }
    const id = channelId.toString();
    const signature = payment.payload.signature;

    // 1. The channel must exist on-chain, pay to us, be open, and not be about to expire.
    const onChain = await publicClient.readContract({
      address: deployment.paymentChannel, abi: paymentChannelAbi, functionName: "getChannel", args: [channelId],
    });
    if (onChain.payer === "0x0000000000000000000000000000000000000000") return { ok: false, reason: `channel ${id} does not exist`, channelId: id };
    if (!isAddressEqual(onChain.merchant, MERCHANT)) {
      return { ok: false, reason: `channel ${id} pays a different merchant`, channelId: id };
    }
    if (onChain.closed) return { ok: false, reason: `channel ${id} is closed`, channelId: id };
    if (onChain.expiresAt - Date.now() / 1000 < MIN_SECONDS_TO_EXPIRY) {
      return { ok: false, reason: `channel ${id} expires too soon`, channelId: id };
    }

    // 2. Owner policy: a paused wallet gets no more service.
    if (await isPayerPaused(onChain.payer)) {
      return { ok: false, reason: "payer wallet is paused by its owner", channelId: id };
    }

    // 3. The voucher must add at least one price on top of the best voucher we already hold,
    //    and stay within the deposit locked on-chain.
    const record = state.channels[id];
    const held = record ? BigInt(record.cumulativeAmount) : 0n;
    const baseline = held > onChain.settled ? held : onChain.settled;
    if (cumulative < baseline + PRICE) {
      return {
        ok: false,
        reason: `voucher too low: need at least ${baseline + PRICE}, got ${cumulative}`,
        channelId: id,
      };
    }
    if (cumulative > onChain.deposit) {
      return { ok: false, reason: `channel ${id} deposit exhausted`, channelId: id };
    }

    // 4. The signature must come from the channel's signer key (EIP-712, same digest the contract checks).
    const valid = await verifyTypedData({
      address: onChain.signer,
      domain: voucherDomain(chain.id, deployment.paymentChannel),
      types: voucherTypes,
      primaryType: "Voucher",
      message: { channelId, cumulativeAmount: cumulative },
      signature,
    }).catch(() => false);
    if (!valid) return { ok: false, reason: "voucher signature is not from the channel's signer", channelId: id };

    // Another request may have advanced this channel while verification awaited.
    if (state.channels[id] !== record) {
      return { ok: false, reason: "channel advanced, refresh the voucher", channelId: id };
    }
    const now = Date.now();
    const next: ChannelRecord = {
      channelId: id,
      payer: onChain.payer,
      signer: onChain.signer,
      deposit: onChain.deposit.toString(),
      expiresAt: onChain.expiresAt,
      cumulativeAmount: cumulative.toString(),
      signature,
      calls: (record?.calls ?? 0) + 1,
      firstCallAt: record?.firstCallAt ?? now,
      lastCallAt: now,
    };
    state.channels[id] = next;
    state.recent.push({ t: now, channelId: id, n: next.calls, cumulativeAmount: next.cumulativeAmount });
    if (state.recent.length > 500) state.recent.splice(0, state.recent.length - 500);
    save();
    return { ok: true, record: next };
  }

  function reject(reason: string, channelId?: string) {
    state.rejections.push({ t: Date.now(), reason, channelId });
    if (state.rejections.length > 100) state.rejections.splice(0, state.rejections.length - 100);
    save();
  }

  // ---------------------------------------------------------------- the paid resource

  /** Mock market data. Clearly fake: a smooth pseudo-random walk seeded by the clock. */
  function quote(symbol: string) {
    const base: Record<string, number> = { ETH: 3400, BTC: 97000, SOL: 190 };
    const mid = base[symbol] ?? 100;
    const t = Date.now() / 1000;
    const wobble = Math.sin(t / 7) * 0.004 + Math.sin(t / 1.3) * 0.0015;
    return { symbol, price: Number((mid * (1 + wobble)).toFixed(2)), currency: "USD", at: new Date().toISOString(), mock: true };
  }

  // ---------------------------------------------------------------- HTTP

  const app = new Hono();
  app.use("*", cors({ origin: "*", exposeHeaders: ["X-PAYMENT-RESPONSE"], allowHeaders: ["X-PAYMENT", "Content-Type"] }));

  app.get("/", (c) => c.json({ service: "MiniRail merchant API", paid: "/api/quote?symbol=ETH", info: "/api/info" }));

  // Every /api route below reads the vouchers, so make sure they are loaded first.
  app.use("/api/*", async (c, next) => {
    try {
      await ready();
    } catch (err) {
      console.error("could not load merchant state", (err as Error).name);
      return c.json({ error: "merchant storage is not available right now" }, 503);
    }
    await next();
  });

  app.get("/api/info", (c) =>
    c.json({
      network,
      chainId: chain.id,
      merchant: MERCHANT,
      token: deployment.railUSD,
      channelContract: deployment.paymentChannel,
      scheme: SCHEME,
      price: PRICE.toString(),
      resource: "/api/quote",
    }),
  );

  // The paid endpoint.
  app.get("/api/quote", async (c) => {
    const resource = new URL(c.req.url).pathname;
    const header = c.req.header("X-PAYMENT");

    const paymentRequired = (error: string, channelId?: string) => {
      const body: PaymentRequiredBody = { x402Version: X402_VERSION, error, accepts: [requirements(resource)] };
      const record = channelId ? state.channels[channelId] : undefined;
      if (record) body.channelState = { channelId: record.channelId, cumulativeAmount: record.cumulativeAmount };
      return c.json(body, 402);
    };

    if (!header) return paymentRequired("X-PAYMENT header is required");

    let verdict: Verdict;
    try {
      verdict = await checkPayment(header);
    } catch (err) {
      console.error("payment check failed", (err as Error).name);
      return c.json({ error: "merchant could not verify the payment right now" }, 503);
    }
    if (!verdict.ok) {
      reject(verdict.reason, verdict.channelId);
      return paymentRequired(verdict.reason, verdict.channelId);
    }

    c.header(
      "X-PAYMENT-RESPONSE",
      encodeHeader({
        success: true,
        scheme: SCHEME,
        channelId: verdict.record.channelId,
        cumulativeAmount: verdict.record.cumulativeAmount,
        calls: verdict.record.calls,
      }),
    );
    return c.json(quote((c.req.query("symbol") ?? "ETH").toUpperCase()));
  });

  // Free endpoints for the dashboard and for the agent to resynchronise.
  app.get("/api/channels", (c) => {
    const channels = Object.values(state.channels).sort((a, b) => Number(b.channelId) - Number(a.channelId));
    return c.json({
      chainId: chain.id,
      channelContract: deployment.paymentChannel,
      price: PRICE.toString(),
      totalCalls: channels.reduce((sum, ch) => sum + ch.calls, 0),
      channels,
      recent: state.recent.slice(-200),
      rejections: state.rejections.slice(-20),
    });
  });

  app.get("/api/channels/:id", (c) => {
    const record = state.channels[c.req.param("id")];
    return record ? c.json(record) : c.json({ error: "unknown channel" }, 404);
  });

  return app;
}

export { PRICE, MERCHANT };
