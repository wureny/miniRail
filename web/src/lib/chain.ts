// Which chain the app talks to, and how.
import { createPublicClient, fallback, http, type Address } from "viem";
import { foundry, sepolia } from "viem/chains";
import { deployments, type Deployment } from "../generated/deployments";

type NetworkName = "local" | "sepolia";
const wanted = import.meta.env.VITE_CHAIN as NetworkName | undefined;

/** Sepolia when it has been deployed, otherwise the local anvil chain. Override with VITE_CHAIN. */
export const networkName: NetworkName = wanted ?? (deployments[sepolia.id] ? "sepolia" : "local");
export const isLocal = networkName === "local";

export const LOCAL_RPC: string = import.meta.env.VITE_LOCAL_RPC_URL ?? "http://127.0.0.1:8546";
export const chain = isLocal ? { ...foundry, rpcUrls: { default: { http: [LOCAL_RPC] } } } : sepolia;
export const networkLabel = isLocal ? "Local test chain" : "Ethereum Sepolia";

export const deployment: Deployment | undefined = deployments[chain.id];

// Public endpoints that answer browser requests. Set VITE_SEPOLIA_RPC_URL to put your own first.
const sepoliaRpcs = [
  import.meta.env.VITE_SEPOLIA_RPC_URL as string | undefined,
  "https://sepolia.drpc.org",
  "https://ethereum-sepolia-rpc.publicnode.com",
  "https://1rpc.io/sepolia",
  "https://eth-sepolia.api.onfinality.io/public",
].filter((u): u is string => Boolean(u));

// Contract reads made in the same tick are merged into one eth_call through Multicall3.
// (JSON-RPC batches are refused or capped by most free endpoints.)
export const publicClient = createPublicClient({
  chain,
  batch: isLocal ? undefined : { multicall: true },
  transport: isLocal ? http(LOCAL_RPC, { batch: true }) : fallback(sepoliaRpcs.map((url) => http(url))),
});

/** Where the merchant API runs. It holds the off-chain vouchers. */
/** Where the merchant API lives. An empty string means the same origin as this site. */
export const MERCHANT_API: string = import.meta.env.VITE_MERCHANT_API ?? "http://localhost:8402";

const EXPLORER = "https://sepolia.etherscan.io";
/** Etherscan link, or null on the local chain where there is no explorer. */
export const txUrl = (hash: string) => (isLocal ? null : `${EXPLORER}/tx/${hash}`);
export const addressUrl = (address: Address) => (isLocal ? null : `${EXPLORER}/address/${address}`);

export const DECIMALS = 6;

// anvil's well-known test accounts. Public and worthless; offered only on the local chain
// so the whole demo can be rehearsed without a browser wallet.
export const LOCAL_ACCOUNTS = [
  { role: "Owner", key: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" },
  { role: "Merchant", key: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" },
  { role: "Stranger", key: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" },
] as const;
