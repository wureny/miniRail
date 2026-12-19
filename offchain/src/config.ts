// Shared configuration for the merchant API and the agent script.
// Secrets come from .env at the repo root and are never printed.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, fallback, http, type Hex } from "viem";
import { foundry, sepolia } from "viem/chains";
import { deployments, type Deployment } from "./generated/deployments.js";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const envFile = path.join(repoRoot, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

export type Network = "local" | "sepolia";
export const network = (process.env.NETWORK ?? "local") as Network;
if (network !== "local" && network !== "sepolia") {
  throw new Error(`NETWORK must be "local" or "sepolia", got "${network}"`);
}

export const chain = network === "local" ? foundry : sepolia;

const rpcUrl = network === "local" ? (process.env.LOCAL_RPC_URL ?? "http://127.0.0.1:8546") : process.env.SEPOLIA_RPC_URL;
if (!rpcUrl) throw new Error("SEPOLIA_RPC_URL is not set in .env");

// SEPOLIA_RPC_URL may list several endpoints separated by commas; later ones are used when
// an earlier one fails. The hosted merchant API uses this with public endpoints.
const rpcUrls = rpcUrl.split(",").map((u) => u.trim()).filter(Boolean);
export const transport = () => (rpcUrls.length > 1 ? fallback(rpcUrls.map((u) => http(u))) : http(rpcUrls[0]));
export const publicClient = createPublicClient({ chain, transport: transport() });

const found = deployments[chain.id];
if (!found) {
  throw new Error(`No deployment for chain ${chain.id}. Run "npm run deploy:${network}" first.`);
}
export const deployment: Deployment = found;

// anvil's well-known test accounts #0, #1, #2. Public, worthless, local only.
const ANVIL_KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  agent: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  merchant: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
} as const;

const ENV_NAMES = {
  owner: "DEPLOYER_PRIVATE_KEY",
  agent: "AGENT_PRIVATE_KEY",
  merchant: "MERCHANT_PRIVATE_KEY",
} as const;

/** Returns the private key for a role, or undefined if it is not configured. */
export function keyFor(role: keyof typeof ANVIL_KEYS): Hex | undefined {
  if (network === "local") return ANVIL_KEYS[role];
  const raw = process.env[ENV_NAMES[role]];
  if (!raw) return undefined;
  return (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
}

export function requireKey(role: keyof typeof ANVIL_KEYS): Hex {
  const key = keyFor(role);
  if (!key) throw new Error(`${ENV_NAMES[role]} is not set in .env`);
  return key;
}

export const merchantPort = Number(process.env.MERCHANT_PORT ?? 8402);
export const merchantUrl = process.env.MERCHANT_URL ?? `http://localhost:${merchantPort}`;

export function txLink(hash: string): string {
  return network === "sepolia" ? `https://sepolia.etherscan.io/tx/${hash}` : `${hash} (local chain)`;
}

export const DECIMALS = 6;
