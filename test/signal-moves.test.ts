import assert from 'node:assert/strict';
import { test } from 'node:test';
import { benchmarkFor, claimTime, elapsedWindows, moveTargets, priceMove, RETENTION_DAYS } from '../src/move-math.ts';
import { parseCandles, parseCoinPrices } from '../src/move-prices.ts';
import { readFileSync } from 'node:fs';
import { selectSolanaPool, SOL_MINT, USDC_MINT } from '../src/solana-registry.ts';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8'));
const minute = 60_000;
const time = new Date('2026-12-03T12:00:00Z');

test('feeds use publication and streams require a unique timestamp for the quote start', () => {
  assert.equal(claimTime({ kind: 'rss', published_at: time, body: '', quote: '' }), +time);
  assert.equal(claimTime({ kind: 'rss', published_at: null, body: '', quote: '' }), null);
  assert.equal(claimTime({ kind: 'rss', published_at: new Date('2026-12-03T00:00:00Z'), body: '', quote: '' }), null);
  assert.equal(claimTime({ kind: 'treasury', published_at: time, body: '', quote: '' }), null);
  const stream = { kind: 'stream', published_at: time, body: '[00:00 S1] Good morning.\n[00:07 S2] Solana fees are down.\n[00:15 S1] Compared with last month.' };
  assert.equal(claimTime({ ...stream, quote: 'Solana fees are down. Compared with last month.' }), +time + 7000);
  assert.equal(claimTime({ ...stream, quote: 'fees are down' }), null);
  assert.equal(claimTime({ ...stream, quote: 'no match' }), null);
  assert.equal(claimTime({ ...stream, body: stream.body + '\n[00:20] Solana fees are down.', quote: 'Solana fees are down.' }), null);
});

test('stream quotes can start in a timed segment inside a merged speaker turn', () => {
  const stream = {
    kind: 'stream',
    published_at: time,
    body: '[00:00 S1] Good morning. Solana fees are down.',
    quote: 'Solana fees are down.',
    segments: [{ at: +time, text: 'Good morning.' }, { at: +time + 2345, text: 'Solana fees are down.' }],
  };
  assert.equal(claimTime(stream), +time + 2345);
  assert.equal(claimTime({ ...stream, segments: stream.segments.slice(1) }), null);
});

test('windows are source-specific and only complete at or after the end', () => {
  assert.deepEqual(elapsedWindows('stream', +time, +time + 22.5 * minute - 1), []);
  assert.deepEqual(elapsedWindows('stream', +time, +time + 75 * minute).map(x => x.name), ['15m', '1h']);
  assert.deepEqual(elapsedWindows('rss', +time, +time + 7 * 1440 * minute + 65 * minute).map(x => x.name), ['1h', '24h', '7d']);
  // The 7d window must settle while the claim and its starting prices are still retained.
  assert.deepEqual(elapsedWindows('rss', +time, +time + RETENTION_DAYS * 1440 * minute - 6 * 60 * minute).map(x => x.name), ['1h', '24h', '7d']);
  assert.deepEqual(elapsedWindows('stream', null, +time + 1440 * minute), []);
});

test('macro proxies are fixed and overlapping targets are deduplicated', () => {
  assert.deepEqual(moveTargets(['rates', 'usd', 'inflation', 'liquidity', 'equities', 'credit', 'labor', 'oil', 'coin:solana', 'cat:depin', 'bad']),
    ['coin:bitcoin', 'coin:solana', 'cat:solana-ecosystem', 'cat:depin']);
  assert.deepEqual(moveTargets(['equities']), ['coin:bitcoin', 'coin:solana']);
  for (const target of ['credit', 'labor', 'oil']) assert.deepEqual(moveTargets([target]), ['coin:bitcoin']);
});

test('move math uses distinct bounded observations, excluding future prices', () => {
  const start = +time;
  const end = start + 15 * minute;
  const points = [{ at: end + 1, price: 140 }, { at: end, price: 120 }, { at: start, price: 100 }];
  assert.deepEqual(priceMove(points, start, end, minute), { startPrice: 100, endPrice: 120, pct: 20 });
  assert.equal(priceMove(points.slice(0, 2), start, end, minute), null);
  // A five-minute series reaches a 15m window's edges through the nearest sample within 2.5 minutes.
  assert.deepEqual(priceMove([{ at: start + 2 * minute, price: 100 }, { at: end - 2 * minute, price: 110 }], start, end, 5 * minute)?.pct, 10);
  assert.equal(priceMove([{ at: start, price: 100 }], start, end, 20 * minute), null);
  assert.equal(priceMove([{ at: start - 2 * minute, price: 100 }, points[1]], start, end, minute), null);
  assert.equal(priceMove([{ at: start, price: 100 }, { at: end, price: 95 }], start, end, minute)?.pct, -5);
});

test('real CoinGecko samples parse into USD points and candles are dated by their close', () => {
  const candles = parseCandles(fixture('coingecko-solana-ohlcv.json'), minute);
  const prices = parseCoinPrices(fixture('coingecko-coin-range.json'));
  assert.equal(candles.length, 3);
  assert.equal(prices.length, 3);
  assert.equal(candles[0].at - candles[1].at, minute);
  assert.equal(candles[0].at % minute, 0);
  assert.ok(prices.every(({ at, price }) => at > 1e12 && price > 0));
  assert.deepEqual(parseCandles({ data: { attributes: { ohlcv_list: [] } } }, minute), []);
});

test('selects the most liquid qualifying pool, matching mints on either side', () => {
  const mint = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
  const pool = (address: string, base: string, quote: string, reserve: string) => ({
    attributes: { address, reserve_in_usd: reserve },
    relationships: { base_token: { data: { id: 'solana_' + base } }, quote_token: { data: { id: 'solana_' + quote } } },
  });
  assert.deepEqual(selectSolanaPool(mint, [
    pool('unqualified', mint, 'another-mint', '10000'),
    pool('smaller', mint, USDC_MINT, '99'),
    pool('larger', SOL_MINT, mint, '100'),
    pool('invalid', mint, SOL_MINT, 'Infinity'),
  ]), 'larger');
  assert.equal(selectSolanaPool(SOL_MINT, [pool('bad', 'another-mint', SOL_MINT, '4')]), undefined);
});

test('benchmarks use BTC for SOL and SOL for Solana tokens and categories', () => {
  assert.equal(benchmarkFor('coin:solana', true), 'bitcoin');
  assert.equal(benchmarkFor('coin:jupiter-exchange-solana', true), 'solana');
  assert.equal(benchmarkFor('cat:solana-ecosystem', false), 'solana');
  assert.equal(benchmarkFor('coin:ethereum', false), 'bitcoin');
  assert.equal(benchmarkFor('coin:bitcoin', false), 'ethereum');
});

test('a +1h move refuses an hourly sample from before the claim', () => {
  const hour = 3_600_000;
  const t = Date.parse('2025-01-02T12:30:00Z');
  const hourly = [{ at: t - 30 * 60_000, price: 100 }, { at: t + 30 * 60_000, price: 120 }];
  assert.equal(priceMove(hourly, t, t + hour, hour), null);
  const fine = [{ at: t - 60_000, price: 100 }, { at: t + hour - 60_000, price: 110 }];
  assert.deepEqual(priceMove(fine, t, t + hour, 5 * 60_000), { startPrice: 100, endPrice: 110, pct: 10 });
});
