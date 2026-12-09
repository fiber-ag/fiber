import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSchema } from './schema.ts';
import { SOL_MINT } from '../src/solana-registry.ts';
import { computeStoryMoves, storyTargets } from '../src/story-moves.ts';

test('storyTargets maps a tokenized stock', () => {
  assert.deepEqual(
    storyTargets([
      { id: 'o:tesla', type: 'org', meta: { us_ticker: 'TSLA', coingecko_stock_id: 'tesla-xstock' } },
      { id: 'cg:solana', type: 'asset', meta: { coingecko_id: 'solana', symbol: 'SOL' } },
      { id: 'o:strategy', type: 'org', meta: { us_ticker: 'MSTR' } },
      { id: 'p:powell', type: 'person', meta: {} },
      { id: 't:rates', type: 'topic', meta: { market: 'rates' } },
      { id: 'cg:no-id', type: 'asset', meta: {} },
    ]),
    [
      { target: 'coin:tesla-xstock', label: 'TSLA via tokenized stock' },
      { target: 'coin:solana', label: null },
    ],
  );
  assert.deepEqual(
    storyTargets([
      { id: 'o:nvidia', type: 'org', meta: { coingecko_stock_id: 'nvidia-xstock' } },
      { id: 'cg:nvidia-xstock', type: 'asset', meta: { coingecko_id: 'nvidia-xstock' } },
    ]),
    [{ target: 'coin:nvidia-xstock', label: 'nvidia via tokenized stock' }],
  );
});

test('a story with no tradable entity writes no move', async () => {
  await withSchema('story_moves_none', async (db) => {
    await db.query(`
      insert into entities (id, type, name, meta) values
        ('p:powell', 'person', 'Powell', '{}'),
        ('t:rates', 'topic', 'Rates', '{"market":"rates"}'),
        ('o:strategy', 'org', 'Strategy', '{"us_ticker":"MSTR"}');
      insert into stories (id, title, status, opened_at, last_claim_at) values
        (1, 'Fed rate path', 'open', '2025-01-02T10:00:00Z', '2025-01-02T12:00:00Z');
      insert into claims (id, statement, stance, certainty, first_said_at) values
        (1, 'c1', null, 'likely', '2025-01-02T10:00:00Z'),
        (2, 'c2', null, 'likely', '2025-01-02T11:00:00Z'),
        (3, 'c3', null, 'likely', '2025-01-02T12:00:00Z');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
        ('claim', '1', 'in_story', 'story', '1'),
        ('claim', '2', 'in_story', 'story', '1'),
        ('claim', '3', 'in_story', 'story', '1'),
        ('claim', '1', 'about', 'entity', 'p:powell'),
        ('claim', '2', 'about', 'entity', 't:rates'),
        ('claim', '3', 'about', 'entity', 'o:strategy');
    `);

    const now = Date.parse('2025-01-02T14:00:00Z');
    assert.deepEqual(await computeStoryMoves(db, now), { stories: 1, moves: 0 });
    assert.equal((await db.query('select 1 from story_moves')).rowCount, 0);
  });
});

test('computeStoryMoves upserts one row per target', async () => {
  await withSchema('story_moves_upsert', async (db) => {
    await db.query(`
      insert into entities (id, type, name, meta) values
        ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","symbol":"SOL"}'),
        ('o:tesla', 'org', 'Tesla', '{"us_ticker":"TSLA","coingecko_stock_id":"tesla-xstock"}');
      insert into stories (id, title, status, opened_at, last_claim_at) values
        (1, 'Open story', 'open', '2025-01-02T10:00:00Z', '2025-01-02T12:00:00Z'),
        (2, 'Too small', 'open', '2025-01-02T10:00:00Z', '2025-01-02T11:00:00Z'),
        (3, 'Closed story', 'closed', '2025-01-02T10:00:00Z', '2025-01-02T12:00:00Z');
      insert into claims (id, statement, stance, certainty, first_said_at, status) values
        (1, 's1 c1', null, 'likely', '2025-01-02T10:00:00Z', 'live'),
        (2, 's1 c2', null, 'likely', '2025-01-02T11:00:00Z', 'live'),
        (3, 's1 c3', null, 'likely', '2025-01-02T12:00:00Z', 'live'),
        (4, 's2 c1', null, 'likely', '2025-01-02T10:00:00Z', 'live'),
        (5, 's2 c2', null, 'likely', '2025-01-02T11:00:00Z', 'live'),
        (6, 's2 c3', null, 'likely', '2025-01-02T12:00:00Z', 'retracted'),
        (7, 's3 c1', null, 'likely', '2025-01-02T10:00:00Z', 'live'),
        (8, 's3 c2', null, 'likely', '2025-01-02T11:00:00Z', 'live'),
        (9, 's3 c3', null, 'likely', '2025-01-02T12:00:00Z', 'live');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
        ('claim', '1', 'in_story', 'story', '1'),
        ('claim', '2', 'in_story', 'story', '1'),
        ('claim', '3', 'in_story', 'story', '1'),
        ('claim', '4', 'in_story', 'story', '2'),
        ('claim', '5', 'in_story', 'story', '2'),
        ('claim', '6', 'in_story', 'story', '2'),
        ('claim', '7', 'in_story', 'story', '3'),
        ('claim', '8', 'in_story', 'story', '3'),
        ('claim', '9', 'in_story', 'story', '3'),
        ('claim', '1', 'about', 'entity', 'cg:solana'),
        ('claim', '2', 'about', 'entity', 'cg:solana'),
        ('claim', '3', 'about', 'entity', 'o:tesla'),
        ('claim', '4', 'about', 'entity', 'cg:solana'),
        ('claim', '7', 'about', 'entity', 'cg:solana');
    `);

    const start = Date.parse('2025-01-02T10:00:00Z');
    const now = Date.parse('2025-01-02T14:00:00Z');
    const from = Date.parse('2025-01-01T23:00:00Z') / 1000;
    const cacheCoin = async (coin: string, end: number, prices: [number, number][]) => {
      const key = `/coins/${coin}/market_chart/range?vs_currency=usd&from=${from}&to=${end / 1000}`;
      await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, now())', [key, JSON.stringify({ prices })]);
    };
    await cacheCoin('solana', now, [[start, 100], [now, 125]]);
    await cacheCoin('tesla-xstock', now, [[start, 200], [now, 190]]);
    await cacheCoin('bitcoin', now, [[start, 1000], [now, 1100]]);

    assert.deepEqual(await computeStoryMoves(db, now), { stories: 1, moves: 2 });
    const rows = (await db.query(
      `select story_id::text, target, start_price, end_price, pct_move, benchmark, benchmark_pct, data_source, label
       from story_moves order by story_id, target`,
    )).rows;
    assert.deepEqual(rows, [
      {
        story_id: '1',
        target: 'coin:solana',
        start_price: 100,
        end_price: 125,
        pct_move: 25,
        benchmark: 'bitcoin',
        benchmark_pct: 10,
        data_source: 'coins',
        label: null,
      },
      {
        story_id: '1',
        target: 'coin:tesla-xstock',
        start_price: 200,
        end_price: 190,
        pct_move: -5,
        benchmark: 'bitcoin',
        benchmark_pct: 10,
        data_source: 'coins',
        label: 'TSLA via tokenized stock',
      },
    ]);

    const later = Date.parse('2025-01-02T16:00:00Z');
    await cacheCoin('solana', later, [[start, 100], [later, 150]]);
    await cacheCoin('tesla-xstock', later, [[start, 200], [later, 220]]);
    await cacheCoin('bitcoin', later, [[start, 1000], [later, 1050]]);

    assert.deepEqual(await computeStoryMoves(db, later), { stories: 1, moves: 2 });
    const updated = (await db.query(
      `select target, end_price, pct_move, benchmark_pct from story_moves where story_id = 1 order by target`,
    )).rows;
    assert.deepEqual(updated, [
      { target: 'coin:solana', end_price: 150, pct_move: 50, benchmark_pct: 5 },
      { target: 'coin:tesla-xstock', end_price: 220, pct_move: 10, benchmark_pct: 5 },
    ]);

    await db.query(`update edges set retracted_at = now() where rel = 'about' and src_id = '3'`);
    assert.deepEqual(await computeStoryMoves(db, later), { stories: 1, moves: 1 });
    assert.deepEqual(
      (await db.query(`select target from story_moves where story_id = 1`)).rows,
      [{ target: 'coin:solana' }],
      'a target no live claim names any more loses its row',
    );

    await db.query(`update edges set retracted_at = now() where rel = 'about' and src_id in ('1', '2')`);
    assert.deepEqual(await computeStoryMoves(db, later), { stories: 1, moves: 0 });
    assert.equal((await db.query(`select 1 from story_moves where story_id = 1`)).rowCount, 0, 'no targets left, no rows left');
  });
});

test('computeStoryMoves uses pinned Solana pools and caps at top 5 targets by claim count', async () => {
  await withSchema('story_moves_pool_cap', async (db) => {
    const jupMint = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
    await db.query(`
      insert into entities (id, type, name, meta) values
        ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","solana_pool":"sol-pool"}'),
        ('cg:jupiter', 'asset', 'Jupiter', '{"coingecko_id":"jupiter","solana_pool":"jup-pool","platforms":{"solana":"${jupMint}"}}'),
        ('cg:a', 'asset', 'A', '{"coingecko_id":"coin-a"}'),
        ('cg:b', 'asset', 'B', '{"coingecko_id":"coin-b"}'),
        ('cg:c', 'asset', 'C', '{"coingecko_id":"coin-c"}'),
        ('cg:d', 'asset', 'D', '{"coingecko_id":"coin-d"}'),
        ('cg:e', 'asset', 'E', '{"coingecko_id":"coin-e"}');
      insert into stories (id, title, status, opened_at, last_claim_at) values
        (1, 'Solana ecosystem', 'open', '2025-01-02T10:00:00Z', '2025-01-02T12:00:00Z');
      insert into claims (id, statement, stance, certainty, first_said_at) values
        (1, 'c1', null, 'likely', '2025-01-02T10:00:00Z'),
        (2, 'c2', null, 'likely', '2025-01-02T11:00:00Z'),
        (3, 'c3', null, 'likely', '2025-01-02T12:00:00Z');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
        ('claim', '1', 'in_story', 'story', '1'),
        ('claim', '2', 'in_story', 'story', '1'),
        ('claim', '3', 'in_story', 'story', '1'),
        ('claim', '1', 'about', 'entity', 'cg:jupiter'),
        ('claim', '2', 'about', 'entity', 'cg:jupiter'),
        ('claim', '3', 'about', 'entity', 'cg:jupiter'),
        ('claim', '1', 'about', 'entity', 'cg:a'),
        ('claim', '2', 'about', 'entity', 'cg:a'),
        ('claim', '1', 'about', 'entity', 'cg:b'),
        ('claim', '2', 'about', 'entity', 'cg:b'),
        ('claim', '1', 'about', 'entity', 'cg:c'),
        ('claim', '2', 'about', 'entity', 'cg:c'),
        ('claim', '1', 'about', 'entity', 'cg:d'),
        ('claim', '2', 'about', 'entity', 'cg:d'),
        ('claim', '1', 'about', 'entity', 'cg:e');
    `);

    const start = Date.parse('2025-01-02T10:00:00Z');
    const now = Date.parse('2025-01-02T14:00:00Z');
    const from = Date.parse('2025-01-01T23:00:00Z') / 1000;
    const hour = 3_600_000;

    const cachePool = async (pool: string, mint: string, p0: number, p1: number) => {
      const key = `/onchain/networks/solana/pools/${pool}/ohlcv/hour?currency=usd&token=${mint}&before_timestamp=${now / 1000 - 1}&limit=30`;
      const payload = {
        data: {
          attributes: {
            ohlcv_list: [
              [(start - hour) / 1000, p0, p0, p0, p0, 1],
              [(now - hour) / 1000, p1, p1, p1, p1, 1],
            ],
          },
        },
      };
      await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, now())', [key, JSON.stringify(payload)]);
    };
    const cacheCoin = async (coin: string, prices: [number, number][]) => {
      const key = `/coins/${coin}/market_chart/range?vs_currency=usd&from=${from}&to=${now / 1000}`;
      await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, now())', [key, JSON.stringify({ prices })]);
    };

    await cachePool('jup-pool', jupMint, 1, 1.5);
    await cachePool('sol-pool', SOL_MINT, 100, 110);
    await cacheCoin('bitcoin', [[start, 1000], [now, 1020]]);
    for (const coin of ['coin-a', 'coin-b', 'coin-c']) await cacheCoin(coin, [[start, 10], [now, 12]]);
    // coin-d has no samples in range -> null move -> writes nothing; coin-e is rank 6 -> never requested.
    await cacheCoin('coin-d', []);

    assert.deepEqual(await computeStoryMoves(db, now), { stories: 1, moves: 4 });
    const rows = (await db.query(
      `select target, pct_move, benchmark, benchmark_pct, data_source from story_moves order by target`,
    )).rows;
    assert.deepEqual(rows, [
      { target: 'coin:coin-a', pct_move: 20, benchmark: 'bitcoin', benchmark_pct: 2, data_source: 'coins' },
      { target: 'coin:coin-b', pct_move: 20, benchmark: 'bitcoin', benchmark_pct: 2, data_source: 'coins' },
      { target: 'coin:coin-c', pct_move: 20, benchmark: 'bitcoin', benchmark_pct: 2, data_source: 'coins' },
      { target: 'coin:jupiter', pct_move: 50, benchmark: 'solana', benchmark_pct: 10, data_source: 'onchain:jup-pool' },
    ]);
  });
});

test('price fetch error on one target does not stop the pass', async () => {
  await withSchema('story_moves_err', async (db) => {
    const { CoinGeckoError } = await import('../src/market-data.ts');
    await db.query(`
      insert into entities (id, type, name, meta) values
        ('cg:broken', 'asset', 'Broken', '{"coingecko_id":"broken"}'),
        ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana"}');
      insert into stories (id, title, status, opened_at, last_claim_at) values
        (1, 'Mixed targets', 'open', '2025-01-02T10:00:00Z', '2025-01-02T12:00:00Z');
      insert into claims (id, statement, stance, certainty, first_said_at) values
        (1, 'c1', null, 'likely', '2025-01-02T10:00:00Z'),
        (2, 'c2', null, 'likely', '2025-01-02T11:00:00Z'),
        (3, 'c3', null, 'likely', '2025-01-02T12:00:00Z');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
        ('claim', '1', 'in_story', 'story', '1'),
        ('claim', '2', 'in_story', 'story', '1'),
        ('claim', '3', 'in_story', 'story', '1'),
        ('claim', '1', 'about', 'entity', 'cg:broken'),
        ('claim', '2', 'about', 'entity', 'cg:broken'),
        ('claim', '3', 'about', 'entity', 'cg:solana');
    `);

    const start = Date.parse('2025-01-02T10:00:00Z');
    const now = Date.parse('2025-01-02T14:00:00Z');
    const from = Date.parse('2025-01-01T23:00:00Z') / 1000;
    const cacheCoin = async (coin: string, prices: [number, number][]) => {
      const key = `/coins/${coin}/market_chart/range?vs_currency=usd&from=${from}&to=${now / 1000}`;
      await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, now())', [key, JSON.stringify({ prices })]);
    };
    await cacheCoin('solana', [[start, 100], [now, 120]]);
    await cacheCoin('bitcoin', [[start, 1000], [now, 1050]]);

    const flaky = {
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes('from coingecko_cache') && typeof params?.[0] === 'string' && params[0].includes('/coins/broken/')) {
          return Promise.reject(new CoinGeckoError(404, params[0]));
        }
        return db.query(sql, params);
      },
    } as unknown as typeof db;

    assert.deepEqual(await computeStoryMoves(flaky, now), { stories: 1, moves: 1 });
    const rows = (await db.query('select target, pct_move, benchmark_pct from story_moves')).rows;
    assert.deepEqual(rows, [{ target: 'coin:solana', pct_move: 20, benchmark_pct: 5 }]);
  });
});
