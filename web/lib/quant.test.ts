import assert from "node:assert/strict";
import { test } from "node:test";
import { atrPct, changePct, ema, performance, rsi, stack, trend, type Candle } from "./quant.ts";

const flat = (c: number, t = 0): Candle => ({ t, o: c, h: c, l: c, c, v: 0 });
const ramp = (n: number, step: number) => Array.from({ length: n }, (_, i) => 100 + i * step);

test("ema seeds with the simple average, then weights by 2/(n+1)", () => {
  assert.deepEqual(ema([1, 2, 3, 4, 5], 3), [NaN, NaN, 2, 3, 4]);
});

test("rsi is 100 on a straight climb, 0 on a straight fall, null when too short", () => {
  assert.equal(rsi(ramp(30, 1)), 100);
  assert.equal(rsi(ramp(30, -1)), 0);
  assert.equal(rsi(ramp(14, 1)), null);
});

test("atr is the bar range as a percent of price when bars do not gap", () => {
  const bars = Array.from({ length: 20 }, (_, i): Candle => ({ t: i, o: 100, h: 101, l: 99, c: 100, v: 0 }));
  assert.equal(atrPct(bars), 2);
});

test("trend and stack read Up/Bull on a climb, Down/Bear on a fall", () => {
  assert.equal(trend(ramp(60, 1)), "Up");
  assert.equal(trend(ramp(60, -1)), "Down");
  assert.equal(stack(ramp(220, 1)), "Bull");
  assert.equal(stack(ramp(220, -0.1)), "Bear");
  assert.equal(stack(ramp(199, 1)), null);
});

test("changePct compares the last close with the close n bars back", () => {
  assert.equal(changePct([100, 50, 80, 125], 3), 25);
});

test("performance measures from the close on or before each lookback date", () => {
  const day = 86_400;
  const now = Date.UTC(2026, 11, 4) / 1000;
  // Close 100 every day for two years, then 150 today.
  const daily = Array.from({ length: 730 }, (_, i) => flat(100, now - (730 - i) * day)).concat(flat(150, now));
  const p = performance(daily, now);
  assert.deepEqual(p, { "1W": 50, "1M": 50, "3M": 50, "6M": 50, YTD: 50, "1Y": 50 });
  assert.equal(performance(daily.slice(-10), now)["1M"], null);
});
