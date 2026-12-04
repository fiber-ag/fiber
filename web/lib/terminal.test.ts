import assert from "node:assert/strict";
import { test } from "node:test";
import { claimTokens, fitInterval, groupByBar, tokenChoices } from "./terminal.ts";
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

test("token choices run majors, then most mentioned, then the rest of the registry A-Z", () => {
  const claims = [{ entities: [ent("asset", "JUP")] }, { entities: [ent("asset", "PUMP"), ent("asset", "JUP")] }, { entities: [ent("asset", "SOL")] }];
  assert.deepEqual(tokenChoices(claims, ["ZRO", "AAVE", "JUP", "BTC"]), [
    { symbol: "BTC", count: 0 },
    { symbol: "ETH", count: 0 },
    { symbol: "SOL", count: 1 },
    { symbol: "JUP", count: 2 },
    { symbol: "PUMP", count: 1 },
    { symbol: "AAVE", count: 0 },
    { symbol: "ZRO", count: 0 },
  ]);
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
