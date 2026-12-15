import assert from "node:assert/strict";
import { test } from "node:test";
import { claimTokens, fitInterval, groupByBar, placeCallouts, talkVsTrade } from "./terminal.ts";
import type { EntityRef } from "./types.ts";

const ent = (type: EntityRef["type"], symbol: string | null): EntityRef => ({
  id: `x:${symbol}`, name: String(symbol), type, symbol, role: "mentioned", image: null, headline: null, roles: [],
});

test("claim tokens are asset symbols only, uppercased, without repeats", () => {
  const entities = [ent("asset", "sol"), ent("org", "JPM"), ent("asset", "SOL"), ent("asset", null), ent("asset", "jup")];
  assert.deepEqual(claimTokens({ entities }), ["SOL", "JUP"]);
});

test("the chart interval is the finest one whose 1000 bars still cover the claim", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  assert.equal(fitInterval("2026-12-04T11:00:00Z", now), "1m");
  assert.equal(fitInterval("2026-12-03T12:00:00Z", now), "15m");
  assert.equal(fitInterval("2026-11-20T12:00:00Z", now), "1h");
  assert.equal(fitInterval("2026-09-01T12:00:00Z", now), "4h");
  assert.equal(fitInterval("2024-01-01T00:00:00Z", now), "1d");
});

test("claims in the same bar share one group, newest first; groups run oldest bar first", () => {
  const claims = [
    { id: 1, at: "2026-12-04T10:05:00Z" },
    { id: 2, at: "2026-12-04T09:10:00Z" },
    { id: 3, at: "2026-12-04T10:50:00Z" },
  ];
  assert.deepEqual(groupByBar(claims, 3_600_000), [
    { time: Date.parse("2026-12-04T09:00:00Z") / 1000, claims: [claims[1]] },
    { time: Date.parse("2026-12-04T10:00:00Z") / 1000, claims: [claims[2], claims[0]] },
  ]);
});

test("callouts take the roomier side, stack clear of each other and the line, and drop when no room is left", () => {
  const area = { x: 0, y: 0, w: 400, h: 300 };
  const size = { w: 100, h: 40 };
  // A flat line across the middle; two points on it at the same x.
  const line = Array.from({ length: 101 }, (_, i) => ({ x: i * 4, y: 150 }));
  const [a, b] = placeCallouts([{ x: 200, y: 150 }, { x: 200, y: 150 }], line, area, size);
  assert.deepEqual(a, { x: 150, y: 150 - 10 - 40, w: 100, h: 40 });
  assert.ok(b && b.y > 150, "second goes to the other side");
  // A point near the top edge goes below; one at the right edge is clamped inside.
  assert.equal(placeCallouts([{ x: 390, y: 10 }], [], area, size)[0]?.x, 300);
  assert.ok(placeCallouts([{ x: 390, y: 10 }], [], area, size)[0]!.y > 10);
  // A plot too short for any callout.
  assert.deepEqual(placeCallouts([{ x: 50, y: 20 }], [], { x: 0, y: 0, w: 400, h: 50 }, size), [null]);
});

test("talk versus trade names agreement, disagreement and the no-signal middle", () => {
  assert.deepEqual(talkVsTrade(21, 31.3), { verdict: "Talk and trade agree.", detail: "Most voices are bearish and sellers lead recent trades." });
  assert.deepEqual(talkVsTrade(80, 30), { verdict: "Talk and trade disagree.", detail: "Most voices are bullish, but sellers lead recent trades." });
  assert.deepEqual(talkVsTrade(50, 70), { verdict: "No clear signal.", detail: "Voices are split and buyers lead recent trades." });
  assert.deepEqual(talkVsTrade(60, 50), { verdict: "No clear signal.", detail: "Most voices are bullish and trades are balanced." });
});
