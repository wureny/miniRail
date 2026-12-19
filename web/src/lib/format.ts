import { formatUnits, parseUnits, type Address } from "viem";
import { DECIMALS } from "./chain";

/** 1234567n -> "1.23" */
export function rusd(value: bigint, digits = 2): string {
  const n = Number(formatUnits(value, DECIMALS));
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** "1.5" -> 1500000n, or null if the text is not a valid amount. */
export function parseRusd(text: string): bigint | null {
  const t = text.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(t)) return null;
  return parseUnits(t, DECIMALS);
}

export const shortAddress = (a: Address | string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
export const sameAddress = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function clock(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function clockShort(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** 3725 -> "1 h 2 min" */
export function duration(seconds: number): string {
  if (seconds <= 0) return "0 min";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h >= 48) return `${Math.floor(h / 24)} days`;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${Math.floor(seconds)} s`;
}

export const num = (n: number | bigint) => Number(n).toLocaleString("en-US");
