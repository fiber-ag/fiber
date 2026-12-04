import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { closeAt, parseBalances, parseCandles, splits, valueSplit } from '../src/treasury.ts';

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`fixtures/${name}`, import.meta.url), 'utf8'));

test('the value split has a units part and a price part that add up to the change in value', () => {
  const cases = [
    { start: { units: 100, price: 200 }, end: { units: 150, price: 150 } }, // added SOL, lost dollar value
    { start: { units: 2_077_799, price: 180.5 }, end: { units: 0, price: 120.25 } }, // sold everything
    { start: { units: 8_501_298, price: 221.4 }, end: { units: 8_727_694, price: 160.07 } },
  ];
  for (const { start, end } of cases) {
    const s = valueSplit(start, end);
    assert.equal(s.unitsEffectUsd, (end.units - start.units) * end.price);
    assert.equal(s.priceEffectUsd, start.units * (end.price - start.price));
    assert.ok(Math.abs(s.unitsEffectUsd + s.priceEffectUsd - (end.units * end.price - start.units * start.price)) < 1e-6);
    assert.equal(s.totalUsd, s.unitsEffectUsd + s.priceEffectUsd);
  }
  // "How can a company add SOL while its treasury loses dollar value?"
  const s = valueSplit({ units: 100, price: 200 }, { units: 150, price: 150 });
  assert.deepEqual(s, { unitsEffectUsd: 7500, priceEffectUsd: -5000, totalUsd: 2500 });
});

test('pool candles arrive newest first; parsing sorts them oldest first and drops the day still in progress', async () => {
  const o = await fixture('sol-usdc-ohlcv-day.json');
  const raw: number[][] = o.data.attributes.ohlcv_list;
  assert.ok(raw[0][0] > raw[1][0], 'the API returns newest first');
  const today = raw[0][0] * 1000; // the newest candle opened today
  const candles = parseCandles(raw, today + 3_600_000);
  assert.equal(candles.length, raw.length - 1);
  assert.equal(candles[0].day, new Date(raw.at(-1)![0] * 1000).toISOString().slice(0, 10));
  assert.equal(candles.at(-1)!.day, new Date(raw[1][0] * 1000).toISOString().slice(0, 10));
  assert.equal(candles.at(-1)!.close, raw[1][4]);
  assert.ok(candles.every((c, i) => i === 0 || c.day > candles[i - 1].day));
});

test('the price for a balance date is the last completed close at or before it, never after or too stale', () => {
  const candles = [
    { day: '2026-11-07', open: 1, high: 1, low: 1, close: 7, volume_usd: 0 },
    { day: '2026-11-08', open: 1, high: 1, low: 1, close: 8, volume_usd: 0 },
    { day: '2026-11-10', open: 1, high: 1, low: 1, close: 10, volume_usd: 0 },
  ];
  assert.deepEqual(closeAt(candles, '2026-11-10'), { day: '2026-11-10', close: 10 });
  assert.deepEqual(closeAt(candles, '2026-11-09'), { day: '2026-11-08', close: 8 });
  assert.equal(closeAt(candles, '2026-11-06'), null, 'no candle before the date');
  assert.equal(closeAt(candles, '2026-11-20'), null, 'last close is more than 3 days old');
});

test('treasury history becomes one balance per date, oldest first', async () => {
  const h = await fixture('treasury-forward-industries-solana.json');
  const b = parseBalances(h.transactions, 'solana');
  assert.equal(b.length, 10);
  assert.deepEqual(b.at(-1), {
    balance_date: '2026-11-10', balance: 8727694, net_change: 226396,
    source_url: h.transactions[0].source_url,
  });
  assert.ok(b.every((x, i) => i === 0 || x.balance_date > b[i - 1].balance_date));
});

test('splits cover each pair of consecutive balances and leave the price parts empty without a close', () => {
  const candles = [
    { day: '2026-10-01', open: 0, high: 0, low: 0, close: 200, volume_usd: 0 },
    { day: '2026-11-10', open: 0, high: 0, low: 0, close: 150, volume_usd: 0 },
  ];
  const rows = splits(
    [
      { balance_date: '2025-12-31', balance: 50, net_change: 50, source_url: 'a' },
      { balance_date: '2026-10-01', balance: 100, net_change: 50, source_url: 'b' },
      { balance_date: '2026-11-10', balance: 150, net_change: 50, source_url: 'c' },
    ],
    candles,
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].start_price, null, 'no pool data back in 2025');
  assert.equal(rows[0].units_effect_usd, null);
  assert.deepEqual(rows[1], {
    start_date: '2026-10-01', end_date: '2026-11-10', start_units: 100, end_units: 150,
    start_price: 200, end_price: 150, start_price_day: '2026-10-01', end_price_day: '2026-11-10',
    units_effect_usd: 7500, price_effect_usd: -5000, total_usd: 2500, end_source_url: 'c',
  });
});
