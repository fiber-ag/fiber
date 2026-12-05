import assert from "node:assert/strict";
import { test } from "node:test";
import { events, stripCoins, tally, topStories, trending } from "./front.ts";
import type { EntityRef, SignalView } from "./types.ts";

const claim = (id: number, at: string, major: boolean, speaker: string) =>
  ({ id, at, major, speaker: { entityId: speaker, name: speaker } }) as unknown as SignalView;

test("top stories put major claims first, newest first, one per speaker", () => {
  const claims = [
    claim(1, "2026-12-04T10:00:00Z", false, "a"),
    claim(2, "2026-12-04T09:00:00Z", true, "b"),
    claim(3, "2026-12-04T11:00:00Z", true, "c"),
    claim(4, "2026-12-04T12:00:00Z", true, "c"),
    claim(5, "2026-12-04T08:00:00Z", false, "d"),
  ];
  assert.deepEqual(topStories(claims, 3).map((c) => c.id), [4, 2, 1]);
});

test("trending counts each entity once per claim, drops one-offs, and names its most frequent peer", () => {
  const ent = (id: string) => ({ id, name: id.toUpperCase() }) as unknown as EntityRef;
  const about = (id: number, ...ids: string[]) => ({ id, entities: ids.map(ent) }) as unknown as SignalView;
  const claims = [about(1, "btc", "sol", "btc"), about(2, "btc", "sol"), about(3, "btc", "fed"), about(4, "eth"), about(5, "sol")];
  const rows = trending(claims, 5).map((t) => [t.entity.id, t.claims, t.with?.id ?? null]);
  assert.deepEqual(rows, [
    ["btc", 3, "sol"],
    ["sol", 3, "btc"],
  ]);
  assert.deepEqual(trending(claims, 1).map((t) => t.entity.id), ["btc"]);
});

test("the tally keeps one-offs and each entity's newest claim", () => {
  const ent = (id: string) => ({ id, name: id.toUpperCase() }) as unknown as EntityRef;
  const about = (id: number, ...ids: string[]) => ({ id, entities: ids.map(ent) }) as unknown as SignalView;
  const rows = tally([about(9, "sol"), about(8, "btc", "sol"), about(7, "eth")]).map((t) => [t.entity.id, t.claims, t.latest.id]);
  assert.deepEqual(rows, [
    ["sol", 2, 9],
    ["btc", 1, 8],
    ["eth", 1, 7],
  ]);
});

test("the price strip skips stablecoins and wrapped products", () => {
  const coins = [
    { symbol: "BTC", price: 50_000 },
    { symbol: "USDT", price: 0.9988 },
    { symbol: "FIGR_HELOC", price: 1.036 },
    { symbol: "ETH", price: 1550 },
    { symbol: "DOGE", price: 0.05 },
  ];
  assert.deepEqual(stripCoins(coins, 2).map((c) => c.symbol), ["BTC", "ETH"]);
});

test("events keep announcements and roadmaps, major then most reported first", () => {
  const ev = (id: number, kind: string, major: boolean, outlets: number) =>
    ({ id, kind, major, at: `2026-12-04T0${id}:00:00Z`, alsoReportedBy: Array(outlets).fill({}), speaker: { entityId: `s${id}`, name: "x" } }) as unknown as SignalView;
  const claims = [ev(1, "opinion", true, 9), ev(2, "announcement", false, 3), ev(3, "roadmap", true, 0), ev(4, "announcement", false, 0)];
  assert.deepEqual(events(claims, 3).map((c) => c.id), [3, 2, 4]);
});
