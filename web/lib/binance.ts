import type { Candle } from "./quant.ts";

// Binance's market-data-only hosts: no key, CORS open, and reachable where api.binance.com is geo-blocked.
export const KLINES = "https://data-api.binance.vision/api/v3/klines";
export const STREAM = "wss://data-stream.binance.vision/ws";

export const pair = (symbol: string) => `${symbol}USDT`;

/** Candles for `symbol`/USDT, oldest first; null when Binance does not list the pair (it answers 400). */
export async function klines(symbol: string, interval: string, limit: number, signal?: AbortSignal): Promise<Candle[] | null> {
  const res = await fetch(`${KLINES}?symbol=${pair(symbol)}&interval=${interval}&limit=${limit}`, { signal });
  if (!res.ok) return null;
  const rows = (await res.json()) as (string | number)[][];
  return rows.map((k) => ({ t: Math.floor(Number(k[0]) / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
}
