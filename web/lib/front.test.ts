import assert from "node:assert/strict";
import { test } from "node:test";
import { frontLayout, stripCoins, topStories } from "./front.ts";
import type { SignalView } from "./types.ts";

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

test("the lead is the best-ranked story with a picture; the rest keep their rank", () => {
  const withImage = (c: SignalView, image: string | null) => ({ ...c, image }) as SignalView;
  const claims = [
    withImage(claim(1, "2026-12-04T12:00:00Z", true, "a"), null),
    withImage(claim(2, "2026-12-04T11:00:00Z", true, "b"), "https://cdn.example.com/b.jpg"),
    withImage(claim(3, "2026-12-04T10:00:00Z", false, "c"), null),
  ];
  const { lead, side } = frontLayout(claims, 3);
  assert.equal(lead?.id, 2);
  assert.deepEqual(side.map((c) => c.id), [1, 3]);
  assert.equal(frontLayout(claims.map((c) => withImage(c, null)), 3).lead?.id, 1);
  assert.deepEqual(frontLayout([], 3), { lead: null, side: [] });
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
