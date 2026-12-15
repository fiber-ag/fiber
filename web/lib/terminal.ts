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

/** What the price chart needs of a claim to pin it: a signal fits as it is, a claim is mapped to this. */
export type ChartPin = {
  id: number;
  at: string;
  statement: string;
  polarity: string;
  quote: string;
  url: string;
  /** Where "Open claim" leads; the signal's own page when absent. */
  href?: string;
  source: { name: string };
  speaker: { name: string; detail: string; avatar?: string; image: string | null };
};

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

export type Box = { x: number; y: number; w: number; h: number };
type Point = { x: number; y: number };

/** Gaps a bubble tries between itself and its point, nearest first; no leader line, so it stays close. */
const REACH = [10, 30, 56, 90];
const PAD = 6;

/**
 * Callout boxes for chart points, like an annotated news chart: each tries above and below its point (centred or
 * hanging to one side) at growing distances (the roomier half of the plot first), inside `area`, clear of earlier callouts and of every `obstacle`
 * (the price line, the points). Earlier points win; a point that finds no room gets null.
 */
export function placeCallouts(points: Point[], obstacles: Point[], area: Box, size: { w: number; h: number }): (Box | null)[] {
  const taken: Box[] = [];
  const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  return points.map((p) => {
    const clamp = (x: number) => Math.min(Math.max(area.x, x), area.x + area.w - size.w);
    // Centred on the point, else hanging left or right of it.
    const xs = [clamp(p.x - size.w / 2), clamp(p.x - size.w + 16), clamp(p.x - 16)];
    const sides = p.y < area.y + area.h / 2 ? [true, false] : [false, true];
    for (const d of REACH) {
      for (const [below, x] of sides.flatMap((s) => xs.map((x) => [s, x] as const))) {
        const b = { x, y: below ? p.y + d : p.y - d - size.h, w: size.w, h: size.h };
        if (b.y < area.y || b.y + b.h > area.y + area.h) continue;
        const g = { x: b.x - PAD, y: b.y - PAD, w: b.w + 2 * PAD, h: b.h + 2 * PAD };
        if (taken.some((t) => overlaps(g, t))) continue;
        if (obstacles.some((q) => q.x >= g.x && q.x <= g.x + g.w && q.y >= g.y && q.y <= g.y + g.h)) continue;
        taken.push(b);
        return b;
      }
    }
    return null;
  });
}

const LEAN = { up: { talk: "bullish", trade: "buyers" }, down: { talk: "bearish", trade: "sellers" } } as const;
const lean = (pct: number) => (pct >= 55 ? "up" : pct <= 45 ? "down" : "flat");

/** One line on whether what people say matches what traders do, from the bullish share of sided claims and the buy share of volume. */
export function talkVsTrade(bullPct: number, buyPct: number): { verdict: string; detail: string } {
  const talk = lean(bullPct), trade = lean(buyPct);
  if (talk === "flat" || trade === "flat") {
    return {
      verdict: "No clear signal.",
      detail: `${talk === "flat" ? "Voices are split" : `Most voices are ${LEAN[talk].talk}`} and ${trade === "flat" ? "trades are balanced" : `${LEAN[trade].trade} lead recent trades`}.`,
    };
  }
  return talk === trade
    ? { verdict: "Talk and trade agree.", detail: `Most voices are ${LEAN[talk].talk} and ${LEAN[trade].trade} lead recent trades.` }
    : { verdict: "Talk and trade disagree.", detail: `Most voices are ${LEAN[talk].talk}, but ${LEAN[trade].trade} lead recent trades.` };
}
