import { PiArrowRight, PiArrowsClockwise } from "react-icons/pi";
import { useEffect, useState } from "react";
import { ProjectLinks, ReviewGuide } from "../components/Review";
import { Addr, TxLink } from "../components/bits";
import { deployment, networkLabel, isLocal } from "../lib/chain";
import { num } from "../lib/format";
import { gas } from "../generated/gas";

const CALLS = 100;

export function How() {
  return (
    <div className="page how">
      <Rail />
      {!isLocal && <ReviewGuide />}
      <Steps />
      <Gas />
      <Limits />
      <Contracts />
    </div>
  );
}

function Rail() {
  // Plays once: 100 vouchers tick past, then one settlement lands.
  const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const [signed, setSigned] = useState(reduced ? CALLS : 0);
  const [settled, setSettled] = useState(reduced);
  const [run, setRun] = useState(0);

  useEffect(() => {
    if (reduced) return;
    setSigned(0);
    setSettled(false);
    let n = 0;
    let interval: number | undefined;
    let last: number | undefined;
    const start = window.setTimeout(() => {
      interval = window.setInterval(() => {
        n += 1;
        setSigned(n);
        if (n >= CALLS) {
          window.clearInterval(interval);
          last = window.setTimeout(() => setSettled(true), 400);
        }
      }, 25);
    }, 400);
    return () => {
      window.clearTimeout(start);
      window.clearInterval(interval);
      window.clearTimeout(last);
    };
  }, [run, reduced]);

  return (
    <header>
      <h1>100 API calls, <em>2 transactions</em></h1>
      <p className="lede">
        An agent buys 100 API quotes at 0.01 RUSD each. The owner sets a budget, the agent signs each purchase, and the merchant collects 1 RUSD in a single settlement.
      </p>
      <div className="journey">
        {isLocal ? <>
        <a className="btn primary" href="#/owner">Open owner console <PiArrowRight /></a>
        <a className="link" href="#/merchant">View merchant dashboard <PiArrowRight /></a>
        </> : <>
          <a className="btn primary" href="#/merchant">Explore recorded demo <PiArrowRight /></a>
          <ProjectLinks />
        </>}
      </div>
      <div className={`panel rail ${settled ? "rail-settled" : ""}`}>
        <div className="rail-row">
          <span className="rail-name">On Ethereum</span>
          <div className="rail-chain">
            <span className="rail-tx rail-tx-on">Tx 1 · Open channel</span>
            <span className="rail-link" />
            <span className="rail-tx rail-tx-settle">Tx 2 · Settle</span>
          </div>
        </div>
        <div className="rail-row">
          <span className="rail-name">Off-chain</span>
          <div className="rail-ticks">
            {Array.from({ length: CALLS }, (_, i) => (
              <i key={i} className={i < signed ? "on" : ""} />
            ))}
          </div>
        </div>
        <div className="rail-foot">
          <span>Example · {signed} vouchers · {(signed / 100).toFixed(2)} RUSD {settled ? "settled" : "signed"}</span>
          <button hidden={reduced} className="link" onClick={() => setRun((r) => r + 1)}>
            <PiArrowsClockwise /> Replay
          </button>
        </div>
      </div>
    </header>
  );
}

const STEPS = [
  { title: "Set the rules", body: "Fund the wallet, allow a merchant and set daily limits. Setup transactions are counted separately.", where: "Owner setup", chain: true },
  { title: "Open a channel", body: "The API returns HTTP 402 with its price. The wallet checks the rules and locks 1 RUSD.", where: "Transaction 1", chain: true },
  { title: "Sign each call", body: "The agent signs a running total using EIP-712. The merchant verifies the signature before returning each quote.", where: "Off-chain", chain: false },
  { title: "Collect payment", body: "The merchant submits the latest voucher. The contract pays only the amount still owed.", where: "Transaction 2", chain: true },
];

function Steps() {
  return (
    <section>
      <h2>How it works</h2>
      <ol className="steps">
        {STEPS.map((s) => (
          <li key={s.title} className={s.chain ? "on-chain" : ""}>
            <h3>{s.title}</h3>
            <p>{s.body}</p>
            <span className="where">{s.where}</span>
          </li>
        ))}
      </ol>
      <p className="note">{isLocal
        ? "Try it locally. Select Owner, check the budget, then click Run 100 calls. Switch to Merchant and settle the latest voucher."
        : "Explore the historical run without a wallet. Live activity shows the current API and may contain different channels. Funding and rule changes are counted separately."}</p>
    </section>
  );
}

function Gas() {
  const perCall = Number(gas.eip3009PerCall);
  const channel = Number(gas.channelOpen) + Number(gas.channelSettle);
  const rows = [
    { name: "EIP-3009 transfer per call", gas: perCall * CALLS, txs: 100, win: false },
    { name: "AgentWallet.pay per call", gas: Number(gas.walletPayPerCall) * CALLS, txs: 100, win: false },
    { name: "One MiniRail channel", gas: channel, txs: 2, win: true },
  ];
  const max = Math.max(...rows.map((r) => r.gas));
  return (
    <section>
      <h2>Estimated gas for 100 calls</h2>
      <div className="bars">
        {rows.map((r) => (
          <div key={r.name} className="bar-row">
            <span>{r.name}</span>
            <div className="bar-line">
              <div className={`bar ${r.win ? "bar-win" : ""}`} style={{ width: `${Math.max((r.gas / max) * 100, 0.6)}%` }} />
            </div>
              <span className="bar-value">
                {num(r.gas)} <span className="muted">in {r.txs} txs</span>
              </span>
          </div>
        ))}
      </div>
      <p className="caption">
        {(100 - (channel / (perCall * CALLS)) * 100).toFixed(1)}% less gas than individual EIP-3009 transfers in this example. The estimates use {gas.samples} samples per direct method
        and one channel on {(gas.network as string) === "sepolia" ? "Sepolia" : "a local test chain"}. The first channel can cost more.
      </p>
      {!isLocal && <p className="caption">The benchmark used a separate channel, #4 (<TxLink hash={gas.txs.open} label="open ↗" /> and <TxLink hash={gas.txs.settle} label="settle ↗" />). Channel #1 was the first run and used 994,187 gas. Per-call totals are projections.</p>}
    </section>
  );
}

function Limits() {
  const rows = [
    ["Agent key stolen", "Today’s remaining budget and open deposits are at risk. Daily limits reset at midnight UTC until the owner pauses or replaces the key."],
    ["Owner pauses", "New payments and channels are rejected. Deposits already locked can still be claimed with vouchers."],
    ["Merchant offline", "After the timeout, anyone can trigger a refund of the remaining deposit to the payer."],
    ["Voucher replayed", "Pays nothing. A voucher is a running total, bound to one channel, contract and chain."],
  ];
  return (
    <section>
      <h2>Limits</h2>
      <table className="table">
        <tbody>
          {rows.map(([q, a]) => (
            <tr key={q}>
              <td style={{ fontWeight: 500 }}>{q}</td>
              <td style={{ textAlign: "left" }} className="muted">{a}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Contracts() {
  if (!deployment) return null;
  const rows = [
    ["RailUSD", "Test stablecoin, EIP-2612 and EIP-3009", deployment.railUSD],
    ["AgentWallet", "Budget, caps, allowlist, pause", deployment.agentWallet],
    ["PaymentChannel", "Deposits, EIP-712 vouchers, timeout", deployment.paymentChannel],
  ] as const;
  return (
    <section>
      <h2>Contracts on {networkLabel}</h2>
      <table className="table">
        <tbody>
          {rows.map(([name, text, address]) => (
            <tr key={name}>
              <td style={{ fontWeight: 500 }}>{name}</td>
              <td className="muted hide-sm">{text}</td>
              <td><Addr value={address} full /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="caption">
        RUSD is a test token with no monetary value. The API follows the request shape of <a href="https://www.x402.org" target="_blank" rel="noreferrer">x402</a> (HTTP 402) with its own channel scheme. It is not the official x402 facilitator.
      </p>
    </section>
  );
}
