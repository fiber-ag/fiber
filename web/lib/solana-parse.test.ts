import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateTradeFlow,
  isSolanaAddress,
  parseSectorSnapshots,
  parseSolanaPools,
  parseSolanaTokenInspection,
  parseSolanaTrades,
} from "./solana-parse.ts";

test("isSolanaAddress validates base58 mints and rejects malformed strings", () => {
  assert.equal(isSolanaAddress("So11111111111111111111111111111111111111112"), true);
  assert.equal(isSolanaAddress("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"), true);
  assert.equal(isSolanaAddress("not-a-mint"), false);
  assert.equal(isSolanaAddress("0OIl11111111111111111111111111111111111111"), false);
  assert.equal(isSolanaAddress(""), false);
});

test("parseSolanaPools sorts pools by reserve USD descending", () => {
  const pools = parseSolanaPools({
    data: [
      {
        attributes: {
          address: "poolSmall",
          name: "JUP / SOL",
          reserve_in_usd: "120000",
          volume_usd: { h24: "45000" },
          base_token_price_usd: "0.81",
          price_change_percentage: { h24: "-2.1" },
          transactions: { h24: { buys: 100, sells: 80, buyers: 50, sellers: 40 } },
        },
        relationships: { dex: { data: { id: "raydium" } } },
      },
      {
        attributes: {
          address: "poolDeep",
          name: "JUP / USDC",
          reserve_in_usd: "9500000",
          volume_usd: { h24: "3200000" },
          base_token_price_usd: "0.82",
          price_change_percentage: { h24: "4.5" },
          transactions: { h24: { buys: 900, sells: 700, buyers: 400, sellers: 300 } },
        },
        relationships: { dex: { data: { id: "orca" } } },
      },
    ],
  });
  assert.equal(pools.length, 2);
  assert.equal(pools[0].address, "poolDeep");
  assert.equal(pools[0].dex, "orca");
  assert.equal(pools[0].reserveUsd, 9_500_000);
  assert.equal(pools[0].buys24h, 900);
});

test("parseSolanaTokenInspection combines token, info, pools, and trade flow", () => {
  const trades = parseSolanaTrades({
    data: [
      { attributes: { tx_hash: "tx1", kind: "buy", volume_in_usd: "300", price_to_in_usd: "1.5", block_timestamp: "2026-12-15T00:00:00Z" } },
      { attributes: { tx_hash: "tx2", kind: "sell", volume_in_usd: "100", price_from_in_usd: "1.4", block_timestamp: "2026-12-15T00:01:00Z" } },
    ],
  });
  assert.deepEqual(aggregateTradeFlow(trades), {
    buyVolumeUsd: 300,
    sellVolumeUsd: 100,
    buyCount: 1,
    sellCount: 1,
    buySharePct: 75,
  });

  const inspection = parseSolanaTokenInspection(
    "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    {
      data: {
        attributes: {
          name: "Jupiter",
          symbol: "jup",
          price_usd: "0.82",
          fdv_usd: "8200000000",
          market_cap_usd: "2200000000",
          volume_usd: { h24: "41000000" },
        },
      },
    },
    {
      data: {
        attributes: {
          gt_score: 91.5,
          holders: { count: 780000, distribution_percentage: { top_10: "38.4" } },
        },
      },
    },
    { data: [] },
    {
      data: [
        { attributes: { tx_hash: "tx1", kind: "buy", volume_in_usd: "300", price_to_in_usd: "1.5", block_timestamp: "2026-12-15T00:00:00Z" } },
      ],
    },
  );
  assert.ok(inspection);
  assert.equal(inspection.symbol, "JUP");
  assert.equal(inspection.gtScore, 91.5);
  assert.equal(inspection.holdersCount, 780_000);
  assert.equal(inspection.top10HoldersPct, 38.4);
  assert.equal(inspection.tradeFlow.buySharePct, 100);
});

test("parseSectorSnapshots filters to tracked sectors in fixed order", () => {
  const sectors = parseSectorSnapshots([
    { id: "unrelated-cat", name: "Other", market_cap: 100 },
    { id: "depin", name: "DePIN", market_cap: 20_000_000_000, market_cap_change_24h: 3.2, volume_24h: 1_000_000_000 },
    { id: "solana-ecosystem", name: "Solana Ecosystem", market_cap: 120_000_000_000, market_cap_change_24h: 5.1, volume_24h: 8_000_000_000 },
  ]);
  assert.deepEqual(sectors.map((s) => s.id), ["solana-ecosystem", "depin"]);
  assert.equal(sectors[0].change24h, 5.1);
});
