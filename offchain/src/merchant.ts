// Runs the merchant API as a local server and keeps its vouchers in a file under offchain/data.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { formatUnits } from "viem";
import { MERCHANT, PRICE, createMerchantApp, stateName, type State } from "./app.js";
import { DECIMALS, chain, deployment, merchantPort, network, repoRoot } from "./config.js";

const dataDir = path.join(repoRoot, "offchain", "data");
const stateFile = path.join(dataDir, stateName);
mkdirSync(dataDir, { recursive: true });

let saveTimer: NodeJS.Timeout | null = null;
const app = createMerchantApp({
  async load() {
    return existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as State) : null;
  },
  save(state) {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeFileSync(stateFile, JSON.stringify(state));
    }, 250);
  },
});

serve({ fetch: app.fetch, port: merchantPort, hostname: network === "local" ? "127.0.0.1" : undefined }, () => {
  console.log(`MiniRail merchant API on http://localhost:${merchantPort}  (${network}, chain ${chain.id})`);
  console.log(`  merchant ${MERCHANT}`);
  console.log(`  price    ${formatUnits(PRICE, DECIMALS)} RUSD per call to GET /api/quote`);
  console.log(`  channels ${deployment.paymentChannel}`);
});
