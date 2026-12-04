import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { computeMoves } from '../src/moves.ts';

test('moves save linked assets and classifier proxies with benchmarks, once per window', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'moves_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('moves-test', 'rss', 'https://example.com/feed', 1);
      insert into items (id, source_id, url, title, body, published_at, triage) values
        ('timed', 'moves-test', 'https://example.com/timed', 'Timed claim', '', '2025-01-02T10:00:00Z', 'in'),
        ('untimed', 'moves-test', 'https://example.com/untimed', 'Undated claim', '', null, 'in');
      insert into signals (item_id, statement, kind, polarity, specific, novel, major, quote, quote_verified, status)
        select id, title, 'fact', 'none', true, true, false, '', true, 'ok' from items;
      insert into entities (id, type, name, meta) values
        ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","symbol":"SOL"}');
      insert into signal_entities (signal_id, entity_id, role) select id, 'cg:solana', 'subject' from signals;
    `);

    const start = Date.parse('2025-01-02T10:00:00Z');
    const end = Date.parse('2025-01-02T11:00:00Z');
    const now = Date.parse('2025-01-02T11:05:00Z');
    const cached = async (key: string, payload: unknown, at = new Date()) => {
      await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, $3)',
        [key, JSON.stringify(payload), at]);
    };
    const recentFrom = now / 1000 - 86_400 + 600;
    const assets = new Map([['bitcoin', 100], ['solana', 50], ['ethereum', 200]]);
    for (const [coin, price] of assets) {
      const path = `/coins/${coin}/market_chart/range?vs_currency=usd&from=${recentFrom}&to=${now / 1000}`;
      await cached(path, { prices: [[start, price], [end, 110]] });
    }
    assert.deepEqual(await computeMoves(db, now), { signals: 1, saved: 1 });
    assert.deepEqual(await computeMoves(db, now), { signals: 1, saved: 0 });

    await db.query(`insert into signal_markets select id, 'rates', 'down', 'v1' from signals`);
    for (const [at, cap] of [[start, 1000], [end, 1200]]) {
      await cached('/coins/categories:' + at,
        [{ id: 'solana-ecosystem', market_cap: cap, updated_at: new Date(at) }], new Date(at));
    }
    assert.deepEqual(await computeMoves(db, now), { signals: 1, saved: 2 });
    const { rows } = await db.query(`
      select target, "window", start_price, end_price, pct_move, benchmark, benchmark_pct, data_source
      from signal_moves order by target
    `);
    assert.deepEqual(rows, [
      { target: 'cat:solana-ecosystem', window: '1h', start_price: 1000, end_price: 1200, pct_move: 20,
        benchmark: 'solana', benchmark_pct: 120, data_source: 'coins' },
      { target: 'coin:bitcoin', window: '1h', start_price: 100, end_price: 110, pct_move: 10,
        benchmark: 'ethereum', benchmark_pct: -45, data_source: 'coins' },
      { target: 'coin:solana', window: '1h', start_price: 50, end_price: 110, pct_move: 120,
        benchmark: 'bitcoin', benchmark_pct: 10, data_source: 'coins' },
    ]);

    const via = await db.query(`select target, via from signal_moves order by target`);
    assert.deepEqual(via.rows, [
      { target: 'cat:solana-ecosystem', via: 'rates' },
      { target: 'coin:bitcoin', via: 'rates' },
      { target: 'coin:solana', via: null },
    ]);

    await db.query(`
      insert into sources (id, kind, url, tier) values ('moves-stream', 'stream', 'https://example.com/live', 1);
      insert into stream_sessions (source_id, video_id, started_at, status)
        values ('moves-stream', 'test', '2025-01-02T09:59:58Z', 'stopped');
      insert into items (id, source_id, url, title, body, published_at, triage, stream_session_id)
        select 'stream', source_id, 'https://example.com/clip', 'Stream',
          '[00:00] Introduction. SOL claim.', started_at, 'in', id from stream_sessions;
      insert into stream_segments (session_id, t0, t1, text, windowed)
        select id, seg.t0, seg.t0 + 2, seg.text, true
        from stream_sessions cross join (values (0, 'Introduction.'), (2, 'SOL claim.')) as seg(t0, text);
      with signal as (
        insert into signals (item_id, statement, kind, polarity, specific, novel, major, quote, quote_verified, status)
          values ('stream', 'SOL claim.', 'fact', 'none', true, true, false, 'SOL claim.', true, 'ok') returning id
      )
      insert into signal_entities (signal_id, entity_id, role) select id, 'cg:solana', 'subject' from signal;
    `);
    assert.deepEqual(await computeMoves(db, now), { signals: 2, saved: 1 });
    const streamMoves = await db.query(`
      select m."window", m.start_price, m.end_price
      from signal_moves m join signals s on s.id = m.signal_id where s.item_id = 'stream'
    `);
    assert.deepEqual(streamMoves.rows, [{ window: '1h', start_price: 50, end_price: 110 }]);
  } finally {
    await db.end();
    try {
      await admin.query(`drop schema ${schema} cascade`);
    } finally {
      await admin.end();
    }
  }
});
