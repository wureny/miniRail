import { deployment } from "../lib/chain";
import { clock, clockShort, rusd, sameAddress } from "../lib/format";
import type { Channel, MerchantApi, WalletState } from "../lib/hooks";

const W = 640;
const H = 220;
const M = { l: 34, r: 8, t: 14, b: 24 };

/** Today's spending against the daily budget: on-chain commitments (steps) and vouchers (line). */
export function SpendChart({ wallet, channels, api, directPayments }: { wallet: WalletState; channels: Channel[]; api?: MerchantApi; directPayments: { t: number; amount: bigint }[] }) {
  const now = Math.floor(Date.now() / 1000);
  const dayStart = wallet.today * 86400;
  const mine = channels.filter((c) => sameAddress(c.payer, deployment!.agentWallet) && c.openedAt >= dayStart);

  const steps = [
    ...mine.map((c) => ({ t: c.openedAt, amount: c.deposit })),
    ...directPayments.filter((p) => p.t >= dayStart),
  ].sort((a, b) => a.t - b.t);
  const known = steps.reduce((sum, s) => sum + s.amount, 0n);
  if (wallet.spentToday > known) steps.unshift({ t: steps[0]?.t ?? now, amount: wallet.spentToday - known });

  // Voucher total over time, rebuilt from the merchant's recent call log.
  const voucherPoints: { t: number; v: bigint }[] = [];
  if (api?.online) {
    const ids = new Set(mine.map((c) => String(c.id)));
    const recent = api.recent.filter((e) => ids.has(e.channelId)).sort((a, b) => a.t - b.t);
    const current = new Map<string, bigint>();
    for (const record of api.channels) {
      if (!ids.has(record.channelId)) continue;
      const firstSeen = recent.find((e) => e.channelId === record.channelId);
      const start = firstSeen ? BigInt(firstSeen.cumulativeAmount) - api.price : BigInt(record.cumulativeAmount);
      current.set(record.channelId, start > 0n ? start : 0n);
    }
    const total = () => [...current.values()].reduce((a, b) => a + b, 0n);
    if (recent.length) voucherPoints.push({ t: Math.floor(recent[0].t / 1000) - 1, v: total() });
    for (const e of recent) {
      current.set(e.channelId, BigInt(e.cumulativeAmount));
      voucherPoints.push({ t: Math.floor(e.t / 1000), v: total() });
    }
    if (!recent.length && total() > 0n) voucherPoints.push({ t: steps[0]?.t ?? now, v: total() });
  }

  const firstT = Math.min(steps[0]?.t ?? now, voucherPoints[0]?.t ?? now, now - 60);
  const t0 = Math.max(firstT - 4, dayStart);
  const t1 = Math.max(now, t0 + 60);
  const top = Number(wallet.dailyBudget > wallet.spentToday ? wallet.dailyBudget : wallet.spentToday) * 1.15 || 1;

  const x = (t: number) => M.l + ((Math.min(Math.max(t, t0), t1) - t0) / (t1 - t0)) * (W - M.l - M.r);
  const y = (v: bigint | number) => H - M.b - (Number(v) / top) * (H - M.t - M.b);

  let running = 0n;
  let locked = `M ${x(t0)} ${y(0)}`;
  for (const s of steps) {
    locked += ` H ${x(s.t)}`;
    running += s.amount;
    locked += ` V ${y(running)}`;
  }
  locked += ` H ${x(t1)}`;

  let voucher = "";
  voucherPoints.forEach((p, i) => (voucher += `${i === 0 ? "M" : " L"} ${x(p.t)} ${y(p.v)}`));
  if (voucherPoints.length) voucher += ` H ${x(t1)}`;

  const yTicks = [...new Set([0n, wallet.dailyBudget])];
  const xTicks = [t0, (t0 + t1) / 2, t1];

  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Spending today against the daily budget">
        <line x1={M.l} x2={W - M.r} y1={y(0)} y2={y(0)} className="chart-base" />
        {yTicks.map((v) => (
          <text key={String(v)} x={M.l - 6} y={y(v) + 4} textAnchor="end" className="chart-axis">
            {rusd(v, v % 1000000n === 0n ? 0 : 2)}
          </text>
        ))}
        {xTicks.map((t, i) => (
          <text key={i} x={x(t)} y={H - 6} textAnchor={i === 0 ? "start" : i === 2 ? "end" : "middle"} className="chart-axis">
            {t1 - t0 < 180 ? clock(t) : clockShort(t)}
          </text>
        ))}
        <line x1={M.l} x2={W - M.r} y1={y(wallet.dailyBudget)} y2={y(wallet.dailyBudget)} className="chart-budget" />
        <path d={locked} className="chart-locked" />
        {voucher && <path d={voucher} className="chart-voucher" />}
      </svg>
      <figcaption>
        <span><i className="key key-locked" />Budget committed</span>
        <span><i className="key key-voucher" />Signed vouchers</span>
        <span><i className="key key-budget" />Daily budget</span>
      </figcaption>
    </figure>
  );
}
