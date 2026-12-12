import assert from "node:assert/strict";
import { test } from "node:test";
import { chartRuns, parsePoints } from "./move-series.ts";

const H = 3_600_000;
const from = Date.parse("2026-12-06T09:26:08Z");
const to = Date.parse("2026-12-12T07:17:50.704Z");

test("a series reads [at, price] pairs inside its window, oldest first, once per moment, and drops what is malformed", () => {
  const raw = [[from + 3 * H, 44_818.2], [from + H, 44_093.9], [from + H, 44_093.9], [from - 1, 43_000], [to + 1, 48_000], [from + 2 * H, 0], [from + 2 * H, "1"], "x", [NaN, 1]];
  assert.deepEqual(parsePoints(raw, from, to), [{ at: from + H, price: 44_093.9 }, { at: from + 3 * H, price: 44_818.2 }]);
  assert.deepEqual(parsePoints(null, from, to), []);
  assert.deepEqual(parsePoints([[from, 1], [to, 2]], from, to).map((p) => p.at), [from, to], "the window's ends count");
});

test("a chart spans the whole window in time and the range in price, and breaks the line over a stretch with nothing cached", () => {
  const span = to - from;
  const points = [0, 1, 2, 3, 40, 41, 80].map((h, i) => ({ at: from + h * H, price: 100 + i }));
  const runs = chartRuns({ from, to, points }, 1000, 40);
  assert.deepEqual(runs.map((r) => r.length), [4, 2, 1], "an hourly line, a gap, a pair, a gap, a lone point");
  assert.equal(runs[0][0][0], 0, "the window's start is the left edge");
  assert.ok(Math.abs(runs[2][0][0] - (80 * H / span) * 1000) < 1e-9, "time is placed across the window, not across the points");
  assert.deepEqual([runs[0][0][1], runs[2][0][1]], [40, 0], "the lowest price on the floor, the highest on the ceiling");
  assert.deepEqual(chartRuns({ from, to, points: [] }, 1000, 40), []);
  assert.deepEqual(chartRuns({ from, to, points: [{ at: from, price: 5 }, { at: from + H, price: 5 }] }, 1000, 40)[0].map(([, y]) => y), [20, 20], "a flat price sits mid-height");
});
