// All data the pages show. Everything on-chain is read straight from the contracts;
// only the unsettled vouchers come from the merchant API.
import { useQuery } from "@tanstack/react-query";
import { parseEventLogs, type Address, type Hash, type Hex, type Log } from "viem";
import { agentWalletAbi, paymentChannelAbi, railUsdAbi } from "../generated/abis";
import { MERCHANT_API, deployment, isLocal, publicClient } from "./chain";

const d = deployment!;
const walletContract = { address: d?.agentWallet, abi: agentWalletAbi } as const;
const channelContract = { address: d?.paymentChannel, abi: paymentChannelAbi } as const;
const tokenContract = { address: d?.railUSD, abi: railUsdAbi } as const;

// ---------------------------------------------------------------- AgentWallet

export type MerchantRule = { merchant: Address; allowed: boolean; dailyCap: bigint; spentToday: bigint };
export type WalletState = {
  owner: Address;
  agent: Address;
  paused: boolean;
  dailyBudget: bigint;
  spentToday: bigint;
  remainingToday: bigint;
  balance: bigint;
  merchants: MerchantRule[];
  /** Day index used by the contract (UTC days since 1970). */
  today: number;
};

export function useWalletState() {
  return useQuery({
    queryKey: ["walletState"],
    refetchInterval: 3000,
    queryFn: async (): Promise<WalletState> => {
      const [owner, agent, paused, dailyBudget, spentToday, remainingToday, balance, merchants, today] =
        await Promise.all([
          publicClient.readContract({ ...walletContract, functionName: "owner" }),
          publicClient.readContract({ ...walletContract, functionName: "agent" }),
          publicClient.readContract({ ...walletContract, functionName: "paused" }),
          publicClient.readContract({ ...walletContract, functionName: "dailyBudget" }),
          publicClient.readContract({ ...walletContract, functionName: "spentToday" }),
          publicClient.readContract({ ...walletContract, functionName: "remainingToday" }),
          publicClient.readContract({ ...walletContract, functionName: "balance" }),
          publicClient.readContract({ ...walletContract, functionName: "getMerchants" }),
          publicClient.readContract({ ...walletContract, functionName: "today" }),
        ]);
      return {
        owner,
        agent,
        paused,
        dailyBudget,
        spentToday,
        remainingToday,
        balance,
        merchants: merchants.map((m) => ({ ...m })),
        today: Number(today),
      };
    },
  });
}

// ---------------------------------------------------------------- PaymentChannel

export type Channel = {
  id: number;
  payer: Address;
  merchant: Address;
  signer: Address;
  deposit: bigint;
  settled: bigint;
  openedAt: number;
  expiresAt: number;
  closed: boolean;
};

export function useChannels() {
  return useQuery({
    queryKey: ["channels"],
    refetchInterval: 3000,
    queryFn: async (): Promise<Channel[]> => {
      const count = await publicClient.readContract({ ...channelContract, functionName: "channelCount" });
      if (count === 0n) return [];
      const list = await publicClient.readContract({ ...channelContract, functionName: "getChannels", args: [1n, count] });
      return list.map((ch, i) => ({
        id: i + 1,
        payer: ch.payer,
        merchant: ch.merchant,
        signer: ch.signer,
        deposit: ch.deposit,
        settled: ch.settled,
        openedAt: Number(ch.openedAt),
        expiresAt: Number(ch.expiresAt),
        closed: ch.closed,
      }));
    },
  });
}

export function useTokenBalance(address?: Address) {
  return useQuery({
    queryKey: ["balance", address],
    enabled: Boolean(address),
    refetchInterval: 4000,
    queryFn: () => publicClient.readContract({ ...tokenContract, functionName: "balanceOf", args: [address!] }),
  });
}

// ---------------------------------------------------------------- merchant API (off-chain vouchers)

export type VoucherRecord = {
  channelId: string;
  payer: Address;
  signer: Address;
  deposit: string;
  expiresAt: number;
  cumulativeAmount: string;
  signature: Hex | null;
  calls: number;
  firstCallAt: number;
  lastCallAt: number;
};
export type CallEvent = { t: number; channelId: string; n: number; cumulativeAmount: string };
export type Rejection = { t: number; reason: string; channelId?: string };
export type MerchantApi =
  | { online: false; reason?: string }
  | { online: true; price: bigint; totalCalls: number; channels: VoucherRecord[]; recent: CallEvent[]; rejections: Rejection[] };

export function useMerchantApi() {
  return useQuery({
    queryKey: ["merchantApi"],
    refetchInterval: 1000,
    queryFn: async (): Promise<MerchantApi> => {
      try {
        const res = await fetch(`${MERCHANT_API}/api/channels`, { signal: AbortSignal.timeout(2500) });
        if (!res.ok) return { online: false };
        const body = await res.json();
        // An API started for another network holds vouchers for other channels with the same ids.
        if (body.chainId !== d.chainId || String(body.channelContract).toLowerCase() !== d.paymentChannel.toLowerCase()) {
          return { online: false, reason: "The merchant API is running for a different network." };
        }
        return { online: true, ...body, price: BigInt(body.price) };
      } catch {
        return { online: false };
      }
    },
  });
}

// ---------------------------------------------------------------- on-chain history (events)

export type Activity = {
  key: string;
  source: "wallet" | "channel";
  name: string;
  args: Record<string, unknown>;
  txHash: Hash;
  blockNumber: bigint;
  timestamp: number;
};

const blockTimes = new Map<bigint, number>();
const eventsAbi = [...agentWalletAbi, ...paymentChannelAbi].filter((x) => x.type === "event");

// Free RPC endpoints only answer eth_getLogs for a few dozen blocks at a time, so on Sepolia
// the history comes from Blockscout's public index (it also returns each log's timestamp).
// Links still point to Etherscan.
const BLOCKSCOUT = "https://eth-sepolia.blockscout.com/api/v2";
const MAX_PAGES = 10; // 50 logs per page, newest first

type IndexedLog = {
  address: { hash: string };
  block_number: number;
  block_timestamp: string;
  data: Hex;
  index: number;
  topics: (Hex | null)[];
  transaction_hash: Hex;
};

async function fetchIndexedLogs(address: Address): Promise<{ logs: Log[]; complete: boolean }> {
  const logs: Log[] = [];
  let next: Record<string, string | number> | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = next ? "?" + new URLSearchParams(Object.entries(next).map(([k, v]) => [k, String(v)])) : "";
    const res = await fetch(`${BLOCKSCOUT}/addresses/${address}/logs${query}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`log index answered ${res.status}`);
    const body = (await res.json()) as { items: IndexedLog[]; next_page_params: Record<string, string | number> | null };
    for (const l of body.items) {
      const blockNumber = BigInt(l.block_number);
      blockTimes.set(blockNumber, Math.floor(Date.parse(l.block_timestamp) / 1000));
      logs.push({
        address: l.address.hash,
        topics: l.topics.filter(Boolean),
        data: l.data,
        blockNumber,
        transactionHash: l.transaction_hash,
        logIndex: l.index,
        transactionIndex: 0,
        blockHash: null,
        removed: false,
      } as unknown as Log);
    }
    next = body.next_page_params;
    if (!next) return { logs, complete: true };
  }
  return { logs, complete: false };
}

// Public RPC endpoints answer eth_getLogs for a few dozen blocks at most.
const TAIL = 40n;
const RETRY_INDEX_MS = 60_000;
const logKey = (l: Log) => `${l.transactionHash}-${l.logIndex}`;
const byPosition = (a: Log, b: Log) => Number(a.blockNumber! - b.blockNumber!) || a.logIndex! - b.logIndex!;

/** What has been loaded so far on Sepolia. `upTo` is the last block already covered. */
let history: { logs: Log[]; upTo: bigint; complete: boolean; indexedAt: number } | null = null;

async function fetchLogs(): Promise<{ logs: Log[]; complete: boolean }> {
  const address = [d.agentWallet, d.paymentChannel];
  const latest = await publicClient.getBlockNumber({ cacheTime: 0 });
  if (isLocal) {
    return { logs: await publicClient.getLogs({ address, fromBlock: BigInt(d.deployBlock), toBlock: latest }), complete: true };
  }

  // The index is asked once (and again after a long gap, or a while after it failed).
  // Everything newer is read from the RPC, which also covers the index being a few blocks behind.
  const stale = !history || latest - history.upTo > TAIL;
  const retry = history && !history.complete && Date.now() - history.indexedAt > RETRY_INDEX_MS;
  if (stale || retry) {
    const first = latest > TAIL ? latest - TAIL : 0n;
    try {
      const parts = await Promise.all(address.map(fetchIndexedLogs));
      const indexed = parts.flatMap((p) => p.logs);
      const seen = new Set(indexed.map(logKey));
      history = {
        logs: [...indexed, ...(history?.logs ?? []).filter((l) => !seen.has(logKey(l)))].sort(byPosition),
        upTo: stale ? first - 1n : history!.upTo,
        complete: parts.every((p) => p.complete),
        indexedAt: Date.now(),
      };
    } catch (err) {
      // Show what the RPC can give and try the index again later.
      if (stale) history = { logs: history?.logs ?? [], upTo: first - 1n, complete: false, indexedAt: Date.now() };
      else history!.indexedAt = Date.now();
      console.warn("transaction history index is not available", (err as Error).message);
    }
  }

  const h = history!;
  if (latest > h.upTo) {
    const fresh = await publicClient.getLogs({ address, fromBlock: h.upTo + 1n, toBlock: latest });
    const seen = new Set(h.logs.map(logKey));
    h.logs = [...h.logs, ...fresh.filter((l) => !seen.has(logKey(l)))].sort(byPosition);
    h.upTo = latest;
  }
  return { logs: h.logs, complete: h.complete };
}

export function useActivity() {
  return useQuery({
    queryKey: ["activity"],
    refetchInterval: isLocal ? 4000 : 8000,
    queryFn: async (): Promise<{ events: Activity[]; complete: boolean }> => {
      const { logs, complete } = await fetchLogs();
      const parsed = parseEventLogs({ abi: eventsAbi, logs });
      const missing = [...new Set(parsed.map((l) => l.blockNumber))].filter((b) => !blockTimes.has(b));
      await Promise.all(
        missing.map(async (blockNumber) => {
          const block = await publicClient.getBlock({ blockNumber });
          blockTimes.set(blockNumber, Number(block.timestamp));
        }),
      );
      const events = parsed.map((l) => ({
        key: `${l.transactionHash}-${l.logIndex}`,
        source: (l.address.toLowerCase() === d.agentWallet.toLowerCase() ? "wallet" : "channel") as Activity["source"],
        name: l.eventName as string,
        args: l.args as unknown as Record<string, unknown>,
        txHash: l.transactionHash,
        blockNumber: l.blockNumber,
        timestamp: blockTimes.get(l.blockNumber) ?? 0,
      }));
      return { events, complete };
    },
  });
}

export { walletContract, channelContract, tokenContract };
