// Deploys the contracts with Foundry, then regenerates the ABI/address files
// used by the merchant API, the agent script and the web app.
//
//   node scripts/deploy.mjs local     -> anvil on 127.0.0.1:8546 (npm run chain), anvil test accounts
//   node scripts/deploy.mjs sepolia   -> reads keys from .env
//
// Private keys are passed to forge through the environment, never on the command line.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const network = process.argv[2] ?? "local";
if (!["local", "sepolia"].includes(network)) {
  console.error("usage: node scripts/deploy.mjs <local|sepolia>");
  process.exit(1);
}

const envFile = path.join(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const require = createRequire(path.join(root, "offchain", "package.json"));
const { privateKeyToAccount } = require("viem/accounts");

// anvil's well-known test accounts #0, #1, #2. Public, worthless, local only.
const ANVIL = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  agent: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  merchant: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
};

const env = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH}` };
if (network === "local") {
  env.DEPLOYER_PRIVATE_KEY = ANVIL.owner;
  env.AGENT_ADDRESS = privateKeyToAccount(ANVIL.agent).address;
  env.MERCHANT_ADDRESS = privateKeyToAccount(ANVIL.merchant).address;
} else {
  const missing = ["SEPOLIA_RPC_URL", "DEPLOYER_PRIVATE_KEY", "AGENT_PRIVATE_KEY", "MERCHANT_ADDRESS"].filter(
    (k) => !process.env[k],
  );
  if (missing.length) {
    console.error(`Missing in .env: ${missing.join(", ")}`);
    process.exit(1);
  }
  const hex = (k) => (k.startsWith("0x") ? k : `0x${k}`);
  env.DEPLOYER_PRIVATE_KEY = hex(process.env.DEPLOYER_PRIVATE_KEY);
  env.AGENT_ADDRESS = privateKeyToAccount(hex(process.env.AGENT_PRIVATE_KEY)).address;
}

const args = ["script", "script/Deploy.s.sol:Deploy", "--rpc-url", network, "--broadcast"];
// --slow sends one transaction at a time. Accounts with an EIP-7702 delegation (for example a
// MetaMask smart account) may only have one transaction in the mempool, so a burst is rejected.
if (network === "sepolia") args.push("--slow");
if (network === "sepolia" && process.env.ETHERSCAN_API_KEY) args.push("--verify");
// node scripts/deploy.mjs sepolia --resume  continues a broadcast that stopped part-way.
if (process.argv.includes("--resume")) args.push("--resume");

console.log(`Deploying to ${network} (agent ${env.AGENT_ADDRESS}, merchant ${env.MERCHANT_ADDRESS})`);
const res = spawnSync("forge", args, { cwd: path.join(root, "contracts"), env, stdio: "inherit" });
if (res.status !== 0) process.exit(res.status ?? 1);

const sync = spawnSync(process.execPath, [path.join(root, "scripts", "sync.mjs")], { stdio: "inherit" });
process.exit(sync.status ?? 0);
