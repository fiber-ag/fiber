import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cgHeaders, cgUrl } from '../src/coingecko-api.ts';

test('the API plan picks the CoinGecko host and key header', () => {
  const saved = { ...process.env };
  try {
    process.env.COINGECKO_API_KEY = 'k';
    delete process.env.COINGECKO_API_PLAN;
    assert.equal(cgUrl('/coins/list'), 'https://pro-api.coingecko.com/api/v3/coins/list');
    assert.deepEqual(cgHeaders(), { 'x-cg-pro-api-key': 'k' });
    process.env.COINGECKO_API_PLAN = 'demo';
    assert.equal(cgUrl('https://pro-api.coingecko.com/api/v3/news?per_page=20'), 'https://api.coingecko.com/api/v3/news?per_page=20');
    assert.deepEqual(cgHeaders(), { 'x-cg-demo-api-key': 'k' });
  } finally {
    process.env = saved;
  }
});
