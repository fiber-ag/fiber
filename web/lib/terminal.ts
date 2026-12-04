import type { SignalView } from "./types.ts";

/** Chart intervals; each maps to a CoinGecko on-chain OHLCV timeframe and a G3 stream interval. `ms` is one bar. */
export const INTERVALS = [
  { id: "1m", ms: 60_000, label: "1 minute" },
  { id: "15m", ms: 15 * 60_000, label: "15 minutes" },
  { id: "1h", ms: 3_600_000, label: "1 hour" },
  { id: "4h", ms: 4 * 3_600_000, label: "4 hours" },
  { id: "1d", ms: 86_400_000, label: "1 day" },
] as const;
export type Interval = (typeof INTERVALS)[number]["id"];

/** Bars fetched per chart load; CoinGecko caps one on-chain OHLCV request at 1000. */
export const BARS = 1000;

/** Ticker symbols of the assets a claim is tagged with, subject first, without repeats. */
export function claimTokens(s: Pick<SignalView, "entities">): string[] {
  const out: string[] = [];
  for (const e of s.entities) {
    const sym = e.type === "asset" ? e.symbol?.toUpperCase() : null;
    if (sym && !out.includes(sym)) out.push(sym);
  }
  return out;
}

/** The finest interval whose loaded history still reaches back past the claim, with room on both sides. */
export function fitInterval(claimAt: string, now: number): Interval {
  const age = Math.max(0, now - Date.parse(claimAt));
  return (INTERVALS.find((i) => i.ms * BARS * 0.8 > age) ?? INTERVALS.at(-1)!).id;
}

export type TokenChoice = { symbol: string; count: number };

/** Every token the picker offers: the majors, then those the loaded claims mention most, then the rest of the registry A–Z. */
export function tokenChoices(claims: Pick<SignalView, "entities">[], registry: string[]): TokenChoice[] {
  const counts = new Map<string, number>();
  for (const c of claims) for (const t of claimTokens(c)) counts.set(t, (counts.get(t) ?? 0) + 1);
  const majors = ["BTC", "ETH", "SOL"];
  const mentioned = [...counts].filter(([t]) => !majors.includes(t)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  const rest = registry.filter((t) => !majors.includes(t) && !counts.has(t)).sort();
  return [...majors, ...mentioned, ...rest].map((symbol) => ({ symbol, count: counts.get(symbol) ?? 0 }));
}

/** Claims bucketed into the chart bar they fall in (bar open time in seconds), oldest bar first, newest claim first within a bar. */
export function groupByBar<T extends { at: string }>(claims: T[], barMs: number): { time: number; claims: T[] }[] {
  const groups = new Map<number, T[]>();
  for (const c of claims) {
    const time = (Math.floor(Date.parse(c.at) / barMs) * barMs) / 1000;
    const list = groups.get(time);
    if (list) list.push(c);
    else groups.set(time, [c]);
  }
  return [...groups]
    .sort((a, b) => a[0] - b[0])
    .map(([time, list]) => ({ time, claims: list.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) }));
}
