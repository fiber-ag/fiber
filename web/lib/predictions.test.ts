import assert from "node:assert/strict";
import { test } from "node:test";
import { hitRateLine, toHitRate, videoLink } from "./predictions.ts";

test("a rate shows only from five settled predictions", () => {
  assert.equal(toHitRate({ settled: 4, hits: 4, unresolved: 0, open: 1 }).rate, null);
  assert.equal(toHitRate({ settled: 10, hits: 7, unresolved: 2, open: 4 }).rate, 0.7);
  assert.deepEqual(toHitRate(undefined), { settled: 0, hits: 0, unresolved: 0, open: 0, rate: null });
});

test("video link carries the quote's second", () => {
  assert.equal(videoLink("abc", 125), "https://www.youtube.com/watch?v=abc&t=125");
  assert.equal(videoLink("abc", null), "https://www.youtube.com/watch?v=abc");
});

test("hit rate line", () => {
  assert.equal(hitRateLine(toHitRate({ settled: 10, hits: 7, unresolved: 2, open: 4 })), "70% · 7 of 10 came true · 2 unresolved · 4 open");
  assert.equal(hitRateLine(toHitRate({ settled: 3, hits: 2, unresolved: 1, open: 4 })), "3 settled · 1 unresolved · 4 open");
  assert.equal(hitRateLine(toHitRate({ settled: 3, hits: 2, unresolved: 0, open: 4 })), "3 settled · 4 open");
});
