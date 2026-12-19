import { checkLog, verifyRun, verifyRules } from "../web/src/lib/verify";

async function main() {
  checkLog();
  console.log("Merchant log: 100 sequential records, each adding 0.01 RUSD.");
  if (process.argv.includes("--offline")) return;
  console.log(await verifyRun());
  console.log(await verifyRules());
}

main().catch(error => {
  console.error(error.shortMessage ?? error.message);
  process.exitCode = 1;
});
