import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COINGECKO_ENDPOINTS,
  coingeckoProTools,
  coingeckoToolMap,
  coingeckoTools,
  pickCoinGeckoTools,
} from '../src/tools/coingecko.ts';
import { executeToolCall } from '../src/tools/types.ts';

function mockFetch(payload: unknown = { ok: true }, status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn: typeof globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  return { fn, calls };
}

test('all 21 CoinGecko endpoints are registered with unique names, descriptions, schemas, and plan counts', () => {
  assert.equal(COINGECKO_ENDPOINTS.length, 21);
  assert.equal(coingeckoTools.length, 21);
  assert.equal(coingeckoToolMap.size, 21);

  const freeTools = coingeckoTools.filter((t) => t.plan === 'free');
  assert.equal(freeTools.length, 8);
  assert.equal(coingeckoProTools.length, 13);

  for (const tool of coingeckoTools) {
    assert.ok(tool.name.startsWith('coingecko_'), tool.name);
    assert.ok(tool.description.trim().length > 0, tool.name);
    assert.equal(tool.input_schema.type, 'object', tool.name);
    assert.ok(tool.plan === 'free' || tool.plan === 'pro', tool.name);
  }

  const picked = pickCoinGeckoTools(['coingecko_simple_price', 'coingecko_news']);
  assert.deepEqual(picked.map((t) => t.name), ['coingecko_simple_price', 'coingecko_news']);
  assert.throws(() => pickCoinGeckoTools(['coingecko_does_not_exist']), /Unknown CoinGecko tool/);
});

test('URL path encoding, query serialization, default params, and Pro vs Demo host switching', async () => {
  const saved = { ...process.env };
  try {
    process.env.COINGECKO_API_KEY = 'test-key';
    delete process.env.COINGECKO_API_PLAN;

    const { fn, calls } = mockFetch({ prices: [] });
    const detailTool = coingeckoToolMap.get('coingecko_coin_detail')!;
    await detailTool.execute({ id: 'wrapped bitcoin/v2', tickers: false, market_data: true }, { fetch: fn });
    assert.equal(
      calls[0].url,
      'https://pro-api.coingecko.com/api/v3/coins/wrapped%20bitcoin%2Fv2?tickers=false&market_data=true',
    );
    assert.deepEqual(calls[0].headers, { 'x-cg-pro-api-key': 'test-key' });

    const marketsTool = coingeckoToolMap.get('coingecko_coins_markets')!;
    await marketsTool.execute({ ids: 'bitcoin,solana', per_page: 10 }, { fetch: fn });
    assert.equal(
      calls[1].url,
      'https://pro-api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=bitcoin%2Csolana&per_page=10',
    );

    process.env.COINGECKO_API_PLAN = 'demo';
    const simplePrice = coingeckoToolMap.get('coingecko_simple_price')!;
    await simplePrice.execute({ ids: 'solana', include_24hr_change: true }, { fetch: fn });
    assert.equal(
      calls[2].url,
      'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true',
    );
    assert.deepEqual(calls[2].headers, { 'x-cg-demo-api-key': 'test-key' });
  } finally {
    process.env = saved;
  }
});

test('coingecko_onchain_trending_pools uses conditional path with and without network', async () => {
  const saved = { ...process.env };
  try {
    process.env.COINGECKO_API_KEY = 'test-key';
    delete process.env.COINGECKO_API_PLAN;

    const { fn, calls } = mockFetch({ data: [] });
    const tool = coingeckoToolMap.get('coingecko_onchain_trending_pools')!;

    await tool.execute({ duration: '1h', page: 2 }, { fetch: fn });
    assert.equal(calls[0].url, 'https://pro-api.coingecko.com/api/v3/onchain/networks/trending_pools?page=2&duration=1h');

    await tool.execute({ network: 'solana', duration: '24h' }, { fetch: fn });
    assert.equal(calls[1].url, 'https://pro-api.coingecko.com/api/v3/onchain/networks/solana/trending_pools?duration=24h');
  } finally {
    process.env = saved;
  }
});

test('missing required parameters throw a descriptive error', async () => {
  const { fn } = mockFetch();
  const ohlcv = coingeckoToolMap.get('coingecko_onchain_pool_ohlcv')!;
  await assert.rejects(
    () => ohlcv.execute({ network: 'solana', pool_address: 'pool1' }, { fetch: fn }),
    /Missing required parameter: timeframe/,
  );

  const range = coingeckoToolMap.get('coingecko_coin_market_chart_range')!;
  await assert.rejects(
    () => range.execute({ id: 'solana', from: 1700000000 }, { fetch: fn }),
    /Missing required parameter: to/,
  );
});

test('executeToolCall catches unknown tools and HTTP errors without throwing', async () => {
  const saved = { ...process.env };
  try {
    process.env.COINGECKO_API_KEY = 'test-key';
    delete process.env.COINGECKO_API_PLAN;

    const unknown = await executeToolCall(coingeckoTools, 'coingecko_missing', {}, {});
    assert.equal(unknown.result.ok, false);
    assert.match(unknown.result.error, /Unknown tool: coingecko_missing/);
    assert.equal(unknown.record.name, 'coingecko_missing');
    assert.equal(unknown.record.error, unknown.result.error);

    const { fn } = mockFetch({ error: 'not found' }, 404);
    const failed = await executeToolCall(coingeckoTools, 'coingecko_coin_detail', { id: 'nope' }, { fetch: fn }, 'call_1');
    assert.equal(failed.result.ok, false);
    assert.match(failed.result.error, /CoinGecko HTTP 404/);
    assert.equal(failed.record.id, 'call_1');
    assert.ok(failed.record.duration_ms >= 0);
  } finally {
    process.env = saved;
  }
});
