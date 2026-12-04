import assert from "node:assert/strict";
import { test } from "node:test";
import { applyTick, bucketPrices, pickPool, type PoolCandidate } from "./market.ts";

const pool = (name: string, liquidity: number, volume24h: number, network = "solana"): PoolCandidate => ({
  network,
  pool: name,
  side: "base",
  name,
  dex: "orca",
  liquidity,
  volume24h,
});

test("pickPool ranks usable pools by 24h volume and drops pools under the liquidity floor", () => {
  assert.equal(pickPool([pool("deep-quiet", 40_000_000, 200_000, "eth"), pool("busy", 5_000_000, 90_000_000, "eth")])?.pool, "busy");
  assert.equal(pickPool([pool("thin-busy", 30_000, 9_000_000, "eth"), pool("ok", 100_000, 10_000, "eth")])?.pool, "ok");
  assert.equal(pickPool([pool("a", 49_999, 1e9)]), null);
  assert.equal(pickPool([]), null);
});

test("pickPool keeps a deep, active Solana pool over a busier one elsewhere, but not a thin or quiet one", () => {
  assert.equal(pickPool([pool("sol", 1_500_000, 2_000_000), pool("eth", 60_000_000, 500_000_000, "eth")])?.pool, "sol");
  assert.equal(pickPool([pool("sol", 277_000, 3_000_000), pool("eth", 60_000_000, 500_000_000, "eth")])?.pool, "eth");
  assert.equal(pickPool([pool("sol", 5_000_000, 100_000), pool("eth", 60_000_000, 500_000_000, "eth")])?.pool, "eth");
});

test("bucketPrices folds points into OHLC bars and skips empty bars", () => {
  const min = 60_000;
  const points: [number, number][] = [
    [5 * min, 10],
    [5 * min + 1000, 12],
    [5 * min + 2000, 9],
    [5 * min + 3000, 11],
    [8 * min, 20],
  ];
  assert.deepEqual(bucketPrices(points, 5 * min), [{ t: 300, o: 10, h: 20, l: 9, c: 20, v: 0 }]);
  assert.deepEqual(bucketPrices(points, min), [
    { t: 300, o: 10, h: 12, l: 9, c: 11, v: 0 },
    { t: 480, o: 20, h: 20, l: 20, c: 20, v: 0 },
  ]);
});

test("applyTick widens the forming bar, or opens the next one", () => {
  const bar = { t: 3600, o: 100, h: 105, l: 98, c: 101, v: 7 };
  assert.deepEqual(applyTick(bar, { t: 3700, price: 110 }, 3_600_000), { t: 3600, o: 100, h: 110, l: 98, c: 110, v: 7 });
  assert.deepEqual(applyTick(bar, { t: 7300, price: 95 }, 3_600_000), { t: 7200, o: 95, h: 95, l: 95, c: 95, v: 0 });
});
