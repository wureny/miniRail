import { useState, type ReactNode } from "react";
import { PiArrowUpRight, PiCheckCircle, PiGithubLogo, PiFileText } from "react-icons/pi";
import { MERCHANT_API, deployment } from "../lib/chain";
import { sameAddress } from "../lib/format";
import { EvidenceMismatch, txs, verifyRules } from "../lib/verify";
import { TxLink } from "./bits";

export const repo = "https://github.com/wureny/miniRail";
const tests = repo + "/actions/workflows/checks.yml";

export function Out({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noreferrer">{children} <PiArrowUpRight aria-hidden /></a>;
}

export function ProjectLinks() {
  return <>
    <Out href={repo}><PiGithubLogo /> GitHub</Out>
    <Out href={repo + "/blob/main/docs/paper.md"}><PiFileText /> Paper draft</Out>
  </>;
}

export function Mode({ page, live }: { page: "owner" | "merchant"; live: boolean }) {
  const route = "#/" + page;
  return <div className="mode">
    <a href={route} aria-current={!live ? "page" : undefined}>{page === "owner" ? "Rule checks" : "Recorded demo"}</a>
    <a href={route + "/live"} aria-current={live ? "page" : undefined}>{page === "owner" ? "Live wallet" : "Live activity"}</a>
  </div>;
}

export function Check({ run, label, fallback }: { run: () => Promise<string>; label: string; fallback: string }) {
  const [result, setResult] = useState<{ state: "ok" | "busy" | "error"; text: string }>();
  async function verify() {
    setResult({state: "busy", text: "Checking…"});
    try {
      setResult({state: "ok", text: await run()});
    } catch (error) {
      setResult({state: "error", text: error instanceof EvidenceMismatch ? error.message : fallback});
    }
  }
  return <div className="check">
    <button className="btn" onClick={verify} disabled={result?.state === "busy"}><PiCheckCircle />{label}</button>
    <span role="status" className={result?.state === "ok" ? "success" : result?.state === "error" ? "red" : "muted"}>{result?.text}</span>
  </div>;
}

async function requestQuote() {
  const res = await fetch(MERCHANT_API + "/api/quote?symbol=ETH", { cache: "no-store", signal: AbortSignal.timeout(9000) });
  const offer = (await res.json()).accepts?.[0];
  if (res.status !== 402 || offer?.chainId !== 11155111 || offer?.scheme !== "minirail-channel"
    || !sameAddress(offer?.asset, deployment?.railUSD) || !sameAddress(offer?.payTo, deployment?.merchant)
    || offer?.maxAmountRequired !== "10000") throw new EvidenceMismatch("The response differs from the expected Sepolia offer.");
  return "HTTP 402 Payment Required · 0.01 RUSD per quote. No funds moved.";
}

export function ReviewGuide() {
  return <section className="guide">
    <div className="section-head"><h2>Verify on Ethereum Sepolia</h2><Out href={tests}>Automated tests</Out></div>
    <div className="guide-row">
      <div><h3>Ask the live API for a quote</h3><p>Send an unpaid request. The merchant should return HTTP 402 with its price.</p></div>
      <Check label="Try the API" run={requestQuote} fallback="API unavailable. Retry or open the saved experiment." />
    </div>
    <div className="guide-row">
      <div><h3>Follow the money</h3><p>Compare 100 merchant log entries with the opening and settlement on Sepolia.</p></div>
      <a href="#/merchant">Inspect channel #1 →</a>
    </div>
    <div className="guide-row">
      <div><h3>Test the spending rules</h3><p>Check the rejected deposit, the owner’s pause and the failed payment.</p></div>
      <a href="#/owner">Review wallet rules →</a>
    </div>
  </section>;
}

export function RuleChecks() {
  return <div className="page owner">
    <header className="head"><h1>Owner console</h1><Mode page="owner" live={false} /></header>
    <div className="panel rule-intro">
      <h2>Who controls the money?</h2>
      <p>The owner set a 5 RUSD daily budget. Opening channel #1 reserved 1 RUSD, leaving 4 RUSD for the day. The wallet checks the entire deposit before any vouchers can be signed.</p>
      <p className="caption">Recorded experiment · 17 Dec 2026 · Read-only</p>
    </div>
    <section>
      <div className="section-head"><h2>Spending rules on Sepolia</h2><Out href={repo + "/blob/main/contracts/src/AgentWallet.sol"}>AgentWallet.sol</Out></div>
      <div className="guide-row"><div><h3>Agent requested another 5 RUSD</h3>
        <p>Only 4 RUSD remained. The contract rejected the new channel.</p><code>DailyBudgetExceeded</code></div>
        <div className="receipt"><span className="red">Reverted</span><TxLink hash={txs.overspend} label="View receipt ↗" /></div></div>
      <div className="guide-row"><div><h3>Owner paused the wallet</h3>
        <p>The pause blocks new deposits and direct payments. Merchants can still redeem valid vouchers against locked funds.</p></div>
        <div className="receipt"><span className="success">Success</span><TxLink hash={txs.pause} label="View receipt ↗" /></div></div>
      <div className="guide-row"><div><h3>Agent tried a direct payment</h3>
        <p>The wallet rejected the payment after the pause.</p><code>WalletPaused</code></div>
        <div className="receipt"><span className="red">Reverted</span><TxLink hash={txs.pausedPay} label="View receipt ↗" /></div></div>
      <p className="caption">The receipts show success or failure. The error names come from replaying the calls against historical state. The tests below check these rules independently.</p>
      <Check label="Check 3 receipts" run={verifyRules} fallback="Sepolia RPC unavailable. Use the receipt links above." />
      <div className="journey"><Out href={tests}>Test results</Out><Out href={repo + "/blob/main/contracts/test/AgentWallet.t.sol"}>Wallet tests</Out><a href="#/merchant">View recorded demo →</a></div>
    </section>
  </div>;
}
