/** One OHLCV bar; `t` is the bar's open time in unix seconds. */
export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };

export type Trend = "Up" | "Down" | "Flat";
export type Stack = "Bull" | "Bear" | "Mixed";

/** Exponential moving average seeded with the simple average of the first `n` values; NaN until then. */
export function ema(values: number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < n) return out;
  let prev = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = prev;
  const k = 2 / (n + 1);
  for (let i = n; i < values.length; i++) out[i] = prev = (values[i] - prev) * k + prev;
  return out;
}

/** Wilder's RSI of the last close; null without `n + 1` closes. */
export function rsi(closes: number[], n = 14): number | null {
  if (closes.length <= n) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}

/** Wilder's average true range as a percent of the last close. */
export function atrPct(candles: Candle[], n = 14): number | null {
  if (candles.length <= n) return null;
  const tr = candles.slice(1).map((b, i) => Math.max(b.h - b.l, Math.abs(b.h - candles[i].c), Math.abs(b.l - candles[i].c)));
  let atr = tr.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < tr.length; i++) atr = (atr * (n - 1) + tr[i]) / n;
  return (atr / candles.at(-1)!.c) * 100;
}

/** MACD line (EMA12 minus EMA26) as a percent of the last close. */
export function macdPct(closes: number[]): number | null {
  const fast = ema(closes, 12).at(-1)!;
  const slow = ema(closes, 26).at(-1)!;
  return Number.isNaN(slow) ? null : ((fast - slow) / closes.at(-1)!) * 100;
}

/** Up when price and EMA20 both sit above EMA50, Down when both sit below. */
export function trend(closes: number[]): Trend | null {
  const e20 = ema(closes, 20).at(-1)!;
  const e50 = ema(closes, 50).at(-1)!;
  if (Number.isNaN(e50)) return null;
  const c = closes.at(-1)!;
  if (c > e50 && e20 > e50) return "Up";
  if (c < e50 && e20 < e50) return "Down";
  return "Flat";
}

/** EMA20 > EMA50 > EMA200 is Bull, the reverse Bear; null without 200 closes. */
export function stack(closes: number[]): Stack | null {
  const [a, b, c] = [20, 50, 200].map((n) => ema(closes, n).at(-1)!);
  if (Number.isNaN(c)) return null;
  return a > b && b > c ? "Bull" : a < b && b < c ? "Bear" : "Mixed";
}

/** Percent change of the last close over the previous `n` bars. */
export function changePct(closes: number[], n: number): number | null {
  if (closes.length <= n) return null;
  const from = closes[closes.length - 1 - n];
  return (closes.at(-1)! / from - 1) * 100;
}

export type Structure = { trend: Trend | null; rsi: number | null; stack: Stack | null; change20: number | null };

export function structure(candles: Candle[]): Structure {
  const closes = candles.map((b) => b.c);
  return { trend: trend(closes), rsi: rsi(closes), stack: stack(closes), change20: changePct(closes, 20) };
}

const DAY = 86_400;
export const PERFORMANCE = ["1W", "1M", "3M", "6M", "YTD", "1Y"] as const;
const LOOKBACK: Record<Exclude<(typeof PERFORMANCE)[number], "YTD">, number> = { "1W": 7, "1M": 30, "3M": 90, "6M": 180, "1Y": 365 };

/** Change from the daily close on or before each lookback date to the latest close; YTD measures from the last close of the prior year. */
export function performance(daily: Candle[], now: number): Record<(typeof PERFORMANCE)[number], number | null> {
  const last = daily.at(-1)?.c;
  const since = (t: number) => {
    const from = daily.findLast((b) => b.t <= t);
    return from && last ? (last / from.c - 1) * 100 : null;
  };
  const yearStart = Date.UTC(new Date(now * 1000).getUTCFullYear(), 0, 1) / 1000;
  return {
    "1W": since(now - LOOKBACK["1W"] * DAY),
    "1M": since(now - LOOKBACK["1M"] * DAY),
    "3M": since(now - LOOKBACK["3M"] * DAY),
    "6M": since(now - LOOKBACK["6M"] * DAY),
    YTD: since(yearStart - DAY),
    "1Y": since(now - LOOKBACK["1Y"] * DAY),
  };
}
