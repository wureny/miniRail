import { useEffect, useState } from "react";
import { Area, AreaChart, CartesianGrid, ReferenceDot, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Check, Mode, Out, repo } from "../components/Review";
import { recording, txs, verifyRun } from "../lib/verify";
import { Addr, Stat, TxLink } from "../components/bits";
import { chain, deployment, isLocal } from "../lib/chain";
import { clock, duration, num, rusd, sameAddress } from "../lib/format";
import {
  channelContract, useActivity, useChannels, useMerchantApi,
  type Activity, type Channel, type VoucherRecord, type CallEvent,
} from "../lib/hooks";
import { useTx } from "../lib/tx";
import { useWallet } from "../lib/wallet";

const d = deployment!;
const units = (amount: bigint | string) => Number(amount) / 1e6;

export function Merchant({ live }: { live: boolean }) {
  return live ? <LiveMerchant /> : <RecordedMerchant />;
}

function RecordedMerchant() {
  const { calls, price, deposit } = recording;
  const end = calls.length + 1; // One more frame for on-chain settlement.
  const [frame, setFrame] = useState(end);
  const [playing, setPlaying] = useState(false);
  const [all, setAll] = useState(false);
  const settled = frame === end;
  const rows = calls.slice(0, frame);
  const total = rows.at(-1)?.cumulativeAmount ?? "0";
  const shown = all ? rows : rows.slice(-5);

  useEffect(() => {
    if (!playing || settled) return;
    const timer = window.setTimeout(() => {
      setFrame(frame + 1);
      if (frame + 1 === end) setPlaying(false);
    }, frame === calls.length ? 700 : 85);
    return () => window.clearTimeout(timer);
  }, [frame, playing, settled, end]);

  const replay = <button className="btn primary" onClick={() => {
    if (settled) setFrame(0);
    setPlaying(!playing);
  }}>{settled ? "Replay 100 calls" : playing ? "Pause replay" : "Resume replay"}</button>;

  return <div className="page merchant recorded">
    <header className="head"><h1>Merchant dashboard</h1><Mode page="merchant" live={false} /></header>
    <div className="stats">
      <Stat label="Paid calls" value={rows.length} />
      <Stat label="On-chain transactions" value={settled ? 2 : 1} />
      <Stat label="Received" value={settled ? rusd(BigInt(total)) : "0.00"} unit="RUSD" />
    </div>
    <div className="cols">
      <section>
        <h2>Cumulative voucher amount</h2>
        <p className="muted">Merchant log · 17 Dec 2026 · No new payments</p>
        <VoucherChart requests={rows} record={{ calls: rows.length, cumulativeAmount: total }}
          channel={{ deposit: BigInt(deposit) }} price={BigInt(price)} />
        <div className="scrub">
          <input type="range" aria-label="Replay position" min={0} max={end} value={frame}
            aria-valuetext={settled ? "Settled" : rows.length + " paid calls"}
            onChange={e => { setPlaying(false); setFrame(e.target.valueAsNumber); }} />
          <span>{settled ? "Settled" : rows.length + " / " + calls.length}</span>
        </div>
        <div className="compact-replay">{replay}</div>
      </section>
      <section className="panel settlement">
        <h2>Channel #1</h2>
        <dl>
          <div><dt>Deposit</dt><dd>1.00 RUSD</dd></div>
          <div><dt>Rate</dt><dd>0.01 RUSD per call</dd></div>
          <div><dt>Signed total</dt><dd>{rusd(BigInt(total))} RUSD</dd></div>
          <div><dt>Settlement</dt><dd className={settled ? "success" : "pending"}>{settled ? "Settled" : "Pending"}</dd></div>
        </dl>
        <div className="wide-replay">{replay}</div>
        <div className="receipt-links"><TxLink hash={txs.open} label="1 · Open ↗" /><TxLink hash={txs.settle} label="2 · Settle ↗" /></div>
      </section>
    </div>
    <section className="check-run">
      <h2>Verify the completed run</h2>
      <p className="muted">The merchant logged each call off-chain. Sepolia records the deposit and the final signed total. Check both receipts and recover the signer directly in your browser.</p>
      <Check run={verifyRun} label="Verify on Sepolia" fallback="Could not read Sepolia. Open the two receipts above to check the amounts." />
    </section>
    <section>
      <div className="section-head"><h2>Request history</h2><Out href={repo + "/blob/main/docs/experiments/channel-1.json"}>Source log</Out></div>
      <table className="table">
        <thead><tr><th>Call</th><th>Time (UTC)</th><th>Endpoint</th><th>Total</th></tr></thead>
        <tbody>{shown.slice().reverse().map(r => <tr key={r.n}>
          <td>#{r.n}</td><td>{new Date(r.t).toISOString().slice(11,23)}</td><td><code>/api/quote</code></td><td>{rusd(BigInt(r.cumulativeAmount))} RUSD</td>
        </tr>)}</tbody>
      </table>
      <div className="journey">
        {rows.length > 5 && <button className="link" onClick={() => setAll(!all)}>{all ? "Show latest 5" : "Show all " + rows.length + " calls"}</button>}
        <a href="#/owner">Review wallet rules →</a>
      </div>
    </section>
  </div>;
}

function LiveMerchant() {
  const channels = useChannels();
  const api = useMerchantApi();
  const activity = useActivity();
  const online = api.data?.online ? api.data : null;
  const [selected, select] = useState<{ id: number; newest: number }>();
  const mine = (channels.data ?? []).filter((c) => sameAddress(c.merchant, d.merchant)).reverse();
  const latest = mine[0];
  const current = latest && selected?.newest === latest.id ? mine.find(c => c.id === selected.id) ?? latest : latest;
  const id = String(current?.id);
  const record = online?.channels.find(r => r.channelId === id);
  const requests = online?.recent.filter(r => r.channelId === id) ?? [];
  const rejected = online?.rejections.filter(r => r.channelId === id) ?? [];
  const events = (activity.data?.events ?? []).filter(e => e.source === "channel" && String(e.args.channelId) === id);
  const count = activity.data?.complete && events.some(e => e.name === "ChannelOpened") &&
    (!current?.settled || events.some(e => e.name === "Settled")) ? new Set(events.map(e => e.txHash)).size : undefined;
  const signed = BigInt(record?.cumulativeAmount ?? 0);
  const owed = current && !current.closed && signed > current.settled ? signed - current.settled : 0n;
  const feed = [
    ...requests.map(r => ({ t: r.t, n: r.n, total: rusd(BigInt(r.cumulativeAmount)), error: "" })),
    ...rejected.map(r => ({ t: r.t, n: null, total: "—", error: r.reason })),
  ].sort((a,b) => b.t - a.t).slice(0, 6);
  return (
    <div className="page merchant">
      <header className="head">
        <h1>Merchant dashboard</h1>
        <div className="head-action">{!isLocal && <Mode page="merchant" live />}
        <span className={`state ${online ? "" : "state-off"}`}>{online ? "API online" : api.isPending ? "Connecting…" : "API offline"}</span></div>
      </header>
      {!online && !api.isPending && <p className="note">{(api.data && !api.data.online && api.data.reason) || "Merchant API unavailable."} Signed vouchers and request history will appear when it reconnects.</p>}
      {channels.isError ? <p className="banner">Unable to read channels. Check the network connection.</p>
        : !channels.data ? <p className="empty">Reading channels…</p>
        : !current ? (
          <section className="empty-channel panel">
            <h2>Waiting for the first call</h2>
            <p>{isLocal ? "Choose Owner in the sidebar and press Run 100 calls." : "Start the agent with npm run agent -- run --calls 100."} The agent will request a quote and open a channel to <Addr value={d.merchant} />.</p>
            <a href="#/owner">Check the wallet budget</a>
          </section>
        ) : (
        <>
          <div className="stats">
            <Stat label="Paid calls" value={online ? record ? num(record.calls) : "—" : "—"} />
            <Stat label={count === 1 ? "On-chain transaction" : "On-chain transactions"} value={count ?? "—"} />
            <Stat label="Unsettled" value={online || current.closed || current.settled === current.deposit ? rusd(owed) : "—"} unit="RUSD" />
          </div>
          <div className="cols">
            <section>
              <h2>Cumulative voucher amount</h2>
              <p className="muted">Running total signed by the agent</p>
              <VoucherChart requests={requests} record={record} channel={current} price={online?.price} />
            </section>
            <Settlement key={id} channel={current} record={record} price={online?.price} owed={owed} count={count} />
          </div>
          <section>
            <h2>Latest requests</h2>
            {feed.length ? (
              <table className="table requests">
                <thead><tr><th>#</th><th>Endpoint</th><th>Status</th><th>Voucher total</th></tr></thead>
                <tbody>{feed.map((entry, i) => (
                  <tr key={entry.t + "-" + i} title={clock(entry.t / 1000)}>
                    <td>{entry.n ? "#" + entry.n : "—"}</td>
                    <td><code>/api/quote</code></td>
                    <td>{entry.error ? <span className="red">402 · {entry.error}</span> : <span className="state success">200 OK</span>}</td>
                    <td>{entry.total}{entry.n && <span className="muted"> RUSD</span>}</td>
                  </tr>
                ))}</tbody>
              </table>
            ) : <p className="empty">No recent requests for this channel.</p>}
          </section>
          <section>
            <div className="section-head">
              <h2>Channel history</h2>
              <span className="muted">Total received · {rusd(mine.reduce((sum,c) => sum + c.settled, 0n))} RUSD</span>
            </div>
            <p>Merchant <Addr value={d.merchant} /></p>
            <div className="channel-switch">
              {mine.map(c => (
                <button key={c.id} className="btn" aria-pressed={c.id === current.id}
                  onClick={() => { select({ id: c.id, newest: latest.id }); window.scrollTo(0, 0); }}>
                  #{c.id} · {c.closed ? "Closed" : c.settled === c.deposit ? "Settled" : "Open"} · {rusd(c.deposit)} RUSD
                </button>
              ))}
            </div>
            <p className="muted">Channel #{id} · Payer <Addr value={current.payer} /> · {rusd(current.deposit)} RUSD deposited</p>
            <EventLinks events={events} />
            {!activity.data?.complete && <p className="muted">Transaction history is incomplete.</p>}
            {record?.signature && (
              <details><summary>Latest signed voucher</summary>
                <p>Signed by <Addr value={record.signer} full /></p>
                <code>Voucher({record.channelId}, {record.cumulativeAmount})<br/>{record.signature}</code>
              </details>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function EventLinks({events}: {events: Activity[]}) {
  const names: Record<string, string> = {ChannelOpened: "Open", Settled: "Settle", ChannelClosed: "Close", ChannelReclaimed: "Reclaim"};
  return <div className="event-links">{events.map(e => (
    <span key={e.key}>{names[e.name]} <TxLink hash={e.txHash} /></span>
  ))}</div>;
}

function Settlement({channel: c, record, price, owed, count}: {
  channel: Channel; record?: VoucherRecord; price?: bigint; owed: bigint; count?: number;
}) {
  const { address, connect, connectLocal } = useWallet();
  const { send, busy } = useTx();
  const isMerchant = sameAddress(address, d.merchant);
  const full = c.settled === c.deposit;
  const seconds = c.expiresAt - Math.floor(Date.now() / 1000);
  const canClose = !c.closed && !full && isMerchant && !!price;
  const status = c.closed ? "Closed" : full ? "Settled" : !price ? "Unknown" : owed ? "Pending" : c.settled ? "Up to date" : "Awaiting calls";
  const submit = (close: boolean) => send(close ? `Close channel #${c.id}` : `Settle ${rusd(owed)} RUSD`, client =>
    client.writeContract({
      ...channelContract, functionName: close ? "close" : "settle",
      args: [BigInt(c.id), c.settled + owed, owed ? record!.signature! : "0x"], account: client.account!, chain,
    }),
  );
  return <section className="panel settlement">
    <h2>Channel #{c.id}</h2>
    <dl>
      <div><dt>Rate</dt><dd>{price ? rusd(price) + " RUSD per call" : "—"}</dd></div>
      <div><dt>Signed total</dt><dd>{price && record ? rusd(BigInt(record.cumulativeAmount)) + " RUSD" : "—"}</dd></div>
      <div><dt>Received on-chain</dt><dd>{rusd(c.settled)} RUSD</dd></div>
      <div><dt>Settlement</dt><dd className={owed ? "pending" : full || c.settled ? "success" : ""}>{status}</dd></div>
    </dl>
    {!address && owed > 0n ?
      <button className="btn primary" onClick={() => isLocal ? connectLocal("Merchant") : connect()}>Connect to settle</button>
      : <button className="btn primary" disabled={!owed || busy || !record?.signature} onClick={() => submit(false)}>
        {busy ? "Confirming…" : owed ? `Settle ${rusd(owed)} RUSD` : status}
      </button>}
    <p className="muted">{full ? "The merchant received the entire deposit." : c.closed ? "Any remaining funds were returned to the payer."
      : seconds <= 0 ? "The payer can reclaim the balance now."
      : owed && count ? `Settlement will be transaction ${count + 1}.` : `Reclaim available in ${duration(seconds)}.`}</p>
    {canClose && c.settled + owed < c.deposit && <button className="link" disabled={busy} onClick={() => submit(true)}>Close and refund unused funds</button>}
  </section>;
}

function VoucherChart({requests, record, channel, price}: {
  requests: Pick<CallEvent, "n" | "cumulativeAmount">[];
  record?: Pick<VoucherRecord, "calls" | "cumulativeAmount">;
  channel: Pick<Channel, "deposit">; price?: bigint;
}) {
  if (!record || !price) return <div className="empty plot-empty">Waiting for signed vouchers</div>;
  const data = requests.map(r => ({ n: r.n, amount: units(r.cumulativeAmount) }));
  if (!data.length) data.push({n: record.calls, amount: units(record.cumulativeAmount)});
  if (data[0].n === 1) data.unshift({ n: 0, amount: 0 });
  const last = data[data.length - 1];
  const max = Math.max(last.n, Math.floor(Number(channel.deposit) / Number(price)));
  const top = units(channel.deposit);
  const ticks = [0, .25, .5, .75, 1];
  return <figure className="voucher-chart" aria-label={`${last.n} paid call${last.n === 1 ? "" : "s"} totaling ${last.amount} RUSD`}>
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <AreaChart data={data} margin={{top: 48, right: 38, left: 0, bottom: 32}}>
        <CartesianGrid vertical={false} strokeDasharray="6 5" stroke="#ccd0e0" />
        <XAxis type="number" dataKey="n" domain={[0, max]} ticks={[...new Set(ticks.map(x => Math.round(x * max)))]}
          tickLine={false} label={{value:"Paid API calls", position:"bottom", offset: 8}} />
        <YAxis width={70} domain={[0, top]} ticks={ticks.map(x => x * top)} tickFormatter={v => v.toFixed(top < .1 ? 3 : 2)}
          tickLine={false} label={{value:"RUSD", angle:-90, position:"insideLeft", offset: 10, style:{textAnchor:"middle"}}} />
        <Tooltip labelFormatter={n => "Call #" + n} formatter={v => [Number(v).toFixed(2) + " RUSD", "Signed"]} />
        <Area type="linear" dataKey="amount" stroke="#4435ed" strokeWidth={2.6} fill="#e6e4ff" fillOpacity={0.95} isAnimationActive={false} />
        <ReferenceDot x={last.n} y={last.amount} r={6} fill="#4435ed" stroke="white" strokeWidth={2} />
      </AreaChart>
    </ResponsiveContainer>
    <output className="chart-tag" style={{
      left: `clamp(52px, calc(70px + (100% - 108px) * ${last.n/max}), 100% - 48px)`,
      bottom: `calc(76px + (100% - 110px) * ${last.amount/top})`,
    }}>{rusd(BigInt(record.cumulativeAmount))} RUSD</output>
  </figure>;
}
