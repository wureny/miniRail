import { useState, type ReactNode } from "react";
import type { Address } from "viem";
import { addressUrl, txUrl } from "../lib/chain";
import { parseRusd, shortAddress, shortHash } from "../lib/format";

/** An address, linked to Etherscan when there is an explorer. */
export function Addr({ value, full = false }: { value: Address; full?: boolean }) {
  const text = full ? value : shortAddress(value);
  const url = addressUrl(value);
  return url ? (
    <a className="mono" href={url} target="_blank" rel="noreferrer" title={value}>
      {text}
    </a>
  ) : (
    <span className="mono" title={value}>
      {text}
    </span>
  );
}

/** A transaction hash, linked to Etherscan when there is an explorer. */
export function TxLink({ hash, label }: { hash: string; label?: string }) {
  const url = txUrl(hash);
  const text = label ?? shortHash(hash);
  return url ? (
    <a className="mono" href={url} target="_blank" rel="noreferrer" title={`${hash} on Etherscan`}>
      {text}
    </a>
  ) : (
    <span className="mono" title={`${hash} (local chain, no explorer)`}>
      {text}
    </span>
  );
}

export function Stat({ label, value, unit, children }: { label: string; value: ReactNode; unit?: string; children?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">
        {value}
        {unit && <span className="stat-unit">{unit}</span>}
      </div>
      {children}
    </div>
  );
}

/**
 * One channel drawn as a track: green = paid on-chain, amber = signed vouchers
 * not settled yet, empty = still locked. `ticks` draws one hairline per call.
 */
export function Track({ deposit, settled, vouchered, closed, ticks }: { deposit: bigint; settled: bigint; vouchered: bigint; closed?: boolean; ticks?: number }) {
  const total = Number(deposit) || 1;
  const settledPct = (Number(settled) / total) * 100;
  const pending = vouchered > settled ? vouchered - settled : 0n;
  const pendingPct = closed ? 0 : (Number(pending) / total) * 100;
  const tickStyle = ticks && ticks > 1 && ticks <= 200 ? { backgroundSize: `${100 / ticks}% 100%` } : undefined;
  return (
    <div className={`track ${closed ? "track-closed" : ""}`} role="img" aria-label={`${settledPct.toFixed(0)}% settled, ${pendingPct.toFixed(0)}% in vouchers`}>
      <div className="track-settled" style={{ width: `${settledPct}%` }} />
      <div className="track-pending" style={{ width: `${pendingPct}%` }} />
      {tickStyle && <div className="track-ticks" style={tickStyle} />}
    </div>
  );
}

/** A RUSD amount shown as text with an Edit link; turns into an input while editing. */
export function EditAmount({ label, disabled, onSave }: { label: string; disabled?: boolean; onSave: (value: bigint) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const value = parseRusd(text);

  if (!editing) {
    return (
      <button className="link" disabled={disabled} onClick={() => setEditing(true)}>
        Edit
      </button>
    );
  }
  const save = async () => {
    if (value === null) return;
    if (await onSave(value)) {
      setEditing(false);
      setText("");
    }
  };
  return (
    <span className="inline-form">
      <input
        autoFocus
        inputMode="decimal"
        value={text}
        aria-label={label}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          if (e.key === "Escape") setEditing(false);
        }}
      />
      <button className="btn" disabled={value === null} onClick={save}>
        Save
      </button>
      <button className="link" onClick={() => setEditing(false)}>
        Cancel
      </button>
    </span>
  );
}
