import type { Market } from "./market.ts";
import type { Candle } from "./quant.ts";

/** History for a ticker from the server's CoinGecko cache; null when CoinGecko has no market for it. */
export async function loadCandles(
  symbol: string,
  interval: string,
  limit: number,
  signal?: AbortSignal,
  source: "market" | "coin" = "market",
): Promise<{ market: Market; candles: Candle[] } | null> {
  const res = await fetch(`/api/candles?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}${source === "coin" ? "&source=coin" : ""}`, { signal });
  return res.ok ? res.json() : null;
}

/** The server relay of CoinGecko's WebSocket for one ticker and interval. */
export const priceStreamUrl = (symbol: string, interval: string) => `/api/prices/stream?symbol=${encodeURIComponent(symbol)}&interval=${interval}`;

/** Where the chart's price comes from, for the header. */
export function marketSource(m: Market): string {
  return m.kind === "pool" ? `${m.name} · ${m.dex} · ${m.network}` : "CoinGecko price";
}
