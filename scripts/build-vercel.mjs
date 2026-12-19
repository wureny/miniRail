// Builds the public site for Vercel: the web app plus the merchant API as one function.
// Output goes to .vercel/output (Vercel's Build Output API, version 3).
//
//   node scripts/build-vercel.mjs
//   npx vercel deploy --prebuilt --prod
//
// The hosted site always uses the Sepolia deployment. No secrets are read or written here:
// the function gets its settings (NETWORK, SEPOLIA_RPC_URL, the Blob token) from the Vercel project.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, ".vercel", "output");
const fn = path.join(out, "functions", "api.func");

rmSync(out, { recursive: true, force: true });
mkdirSync(fn, { recursive: true });

// 1. Web app. An empty VITE_MERCHANT_API means "same origin": the API is served under /api.
execFileSync("npm", ["run", "build"], {
  cwd: path.join(root, "web"),
  stdio: "inherit",
  env: { ...process.env, VITE_CHAIN: "sepolia", VITE_MERCHANT_API: "" },
});
cpSync(path.join(root, "web", "dist"), path.join(out, "static"), { recursive: true });

// 2. Merchant API, bundled into a single file.
const require = createRequire(path.join(root, "offchain", "package.json"));
const { build } = require("esbuild");
await build({
  entryPoints: [path.join(root, "offchain", "src", "vercel.ts")],
  outfile: path.join(fn, "index.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  // Some dependencies still call require() for Node built-ins.
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  logLevel: "warning",
});
writeFileSync(
  path.join(fn, ".vc-config.json"),
  JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, supportsResponseStreaming: true }, null, 2),
);
writeFileSync(path.join(fn, "package.json"), JSON.stringify({ type: "module" }));

// 3. Routes: /api/* goes to the function, everything else is a static file.
writeFileSync(
  path.join(out, "config.json"),
  JSON.stringify({ version: 3, routes: [{ src: "^/api(/.*)?$", dest: "/api" }, { handle: "filesystem" }] }, null, 2),
);

console.log("\nBuilt .vercel/output. Deploy it with: npx vercel deploy --prebuilt --prod");
