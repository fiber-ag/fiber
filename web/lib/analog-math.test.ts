import assert from "node:assert/strict";
import { test } from "node:test";
import { bestPerKey, centroid, dot, median, project2d } from "./analog-math.ts";

const v = (...xs: number[]) => Float32Array.from(xs);

test("centroid is the unit-length shared direction", () => {
  const c = centroid([v(1, 0), v(0, 1)]);
  assert.ok(Math.abs(dot(c, c) - 1) < 1e-6);
  assert.ok(Math.abs(c[0] - c[1]) < 1e-6);
});

test("project2d spreads points along their widest direction, inside the unit square", () => {
  const pts = project2d([v(0, 0, 0), v(10, 0.1, 0), v(20, 0, 0.1), v(30, 0.2, 0)]);
  const xs = pts.map((p) => p[0]);
  assert.deepEqual([Math.min(...xs), Math.max(...xs)], [0, 1]);
  // Order along the long axis is kept (either direction).
  assert.ok(xs.every((x, i) => i === 0 || x > xs[i - 1]) || xs.every((x, i) => i === 0 || x < xs[i - 1]));
});

test("bestPerKey keeps one item per key and counts the rest", () => {
  const out = bestPerKey([{ d: "a", s: 1 }, { d: "a", s: 3 }, { d: "b", s: 2 }, { d: "a", s: 2 }], (t) => t.d, (t) => t.s);
  assert.deepEqual(out.map((o) => [o.d, o.s, o.also]), [["a", 3, 2], ["b", 2, 0]]);
});

test("median handles even, odd and empty", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});
