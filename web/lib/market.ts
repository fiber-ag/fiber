import type { Candle } from "./quant.ts";

/**
 * Where a token's chart comes from, all CoinGecko. A `pool` streams real candles (OnchainOHLCV, G3);
 * a `coin` has no liquid pool, so it streams price ticks (CGSimplePrice, C1) that are bucketed into candles.
 */
export type Market =
  | { kind: "pool"; coinId: string; network: string; pool: string; side: "base" | "quote"; name: string; dex: string; liquidity: number }
  | { kind: "coin"; coinId: string };

/** What the price stream sends: a finished or forming candle from a pool, or a price tick for a coin. */
export type PriceEvent = { kind: "candle"; candle: Candle } | { kind: "tick"; t: number; price: number };

export type PoolCandidate = { network: string; pool: string; side: "base" | "quote"; name: string; dex: string; liquidity: number; volume24h: number };

/** Pools thinner than this swing on single trades; a chart off one would misstate the market. */
export const MIN_LIQUIDITY_USD = 50_000;
/** A Solana pool with this much depth and daily volume tracks the market well enough to win over a busier pool elsewhere. */
export const SOLANA_PREFERRED_USD = 1_000_000;

/**
 * A pool trading less than this a day goes hours between trades, so its candles leave gaps
 * (NVDAon's $81k pool drew 168 of ~1,800 15-minute bars); the coin's aggregate price is continuous.
 */
export const MIN_VOLUME_USD = 250_000;

const busiest = (pools: PoolCandidate[]) => pools.reduce<PoolCandidate | null>((a, b) => (!a || b.volume24h > a.volume24h ? b : a), null);
const usable = (p: PoolCandidate) => p.liquidity >= MIN_LIQUIDITY_USD;
const preferred = (p: PoolCandidate | null) => !!p && p.network === "solana" && p.liquidity >= SOLANA_PREFERRED_USD && p.volume24h >= SOLANA_PREFERRED_USD;

/**
 * The busiest usable Solana pool when it is deep and active; otherwise the busiest usable pool anywhere; otherwise null,
 * so the coin falls back to price ticks. Volume ranks pools because live candles only move on trades:
 * a thin pool drifts from the market (a $277k WBTC pool sat 1% above BTC) and a deep but quiet one goes stale (Curve's WBTC pool).
 */
export function pickPool(candidates: PoolCandidate[]): PoolCandidate | null {
  const ok = candidates.filter(usable);
  const solana = busiest(ok.filter((p) => p.network === "solana"));
  return preferred(solana) ? solana : busiest(ok);
}

/** True once the pick can no longer improve: a preferred Solana pool is in hand. */
export const settled = (candidates: PoolCandidate[]) => preferred(pickPool(candidates));

/** Price points ([ms, price]) grouped into bars of `barMs`, oldest first; a bar with no points is skipped, not invented. */
export function bucketPrices(points: [number, number][], barMs: number): Candle[] {
  const bars: Candle[] = [];
  for (const [ms, price] of [...points].sort((a, b) => a[0] - b[0])) {
    const t = (Math.floor(ms / barMs) * barMs) / 1000;
    const last = bars.at(-1);
    if (last && last.t === t) {
      last.h = Math.max(last.h, price);
      last.l = Math.min(last.l, price);
      last.c = price;
    } else bars.push({ t, o: price, h: price, l: price, c: price, v: 0 });
  }
  return bars;
}

/** The bar a live tick lands in: the current bar widened to the new price, or a new bar opening at it. */
export function applyTick(last: Candle | undefined, tick: { t: number; price: number }, barMs: number): Candle {
  const t = (Math.floor((tick.t * 1000) / barMs) * barMs) / 1000;
  if (last && last.t === t) return { ...last, h: Math.max(last.h, tick.price), l: Math.min(last.l, tick.price), c: tick.price };
  return { t, o: tick.price, h: tick.price, l: tick.price, c: tick.price, v: 0 };
}
