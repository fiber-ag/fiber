import { INTERVALS, type Interval } from "./terminal.ts";

/** Ticker and interval from a request, or an error message; both routes share these limits. */
export function parseMarketParams(p: URLSearchParams): { symbol: string; interval: Interval } | { error: string } {
  const symbol = p.get("symbol")?.toUpperCase() ?? "";
  const interval = p.get("interval") ?? "1h";
  if (!/^[A-Z0-9$]{1,15}$/.test(symbol)) return { error: "symbol must be a ticker" };
  if (!INTERVALS.some((i) => i.id === interval)) return { error: `interval must be one of ${INTERVALS.map((i) => i.id).join(", ")}` };
  return { symbol, interval: interval as Interval };
}
