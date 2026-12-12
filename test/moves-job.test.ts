import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { computeMoves } from '../src/moves.ts';
import { withSchema } from './schema.ts';

test('moves save linked assets and classifier proxies with benchmarks, once per window', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'moves_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('moves-test', 'rss', 'https://example.com/feed', 1);
      insert into entities (id, type, name, meta) values
        ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","symbol":"SOL"}'),
        ('t:rates', 'topic', 'Rates', '{"market":"rates"}');
      insert into episodes (id, source_id, kind, url, title, published_at) values
        (1, 'moves-test', 'article', 'https://example.com/a', 'A', '2025-01-02T10:00:00Z'),
        (2, 'moves-test', 'article', 'https://example.com/b', 'B', null);
      insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (1, 1, 0, 'x', 0, 1, '2025-01-02T10:00:00Z'), (2, 2, 0, 'y', 0, 1, '2025-01-02T10:00:00Z');
      insert into claims (id, statement, stance, certainty, first_said_at) values
        (1, 'timed', null, 'likely', '2025-01-02T10:00:00Z'),
        (2, 'macro', null, 'likely', '2025-01-02T10:00:00Z'),
        (3, 'midnight', null, 'likely', '2025-01-02T00:00:00Z'),
        (4, 'retracted', null, 'likely', '2025-01-02T10:00:00Z'),
        (5, 'untimed', null, 'likely', '2025-01-02T10:00:00Z');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id, retracted_at) values
        ('claim', '1', 'about', 'entity', 'cg:solana', null),
        ('claim', '2', 'about', 'entity', 't:rates', null),
        ('claim', '3', 'about', 'entity', 'cg:solana', null),
        ('claim', '4', 'about', 'entity', 'cg:solana', now()),
        ('claim', '5', 'about', 'entity', 'cg:solana', null);
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id)
        select 'claim', id::text, 'evidenced_by', 'span', case when id = 5 then '2' else '1' end from claims;
    `);

    const start = Date.parse('2025-01-02T10:00:00Z');
    const end = Date.parse('2025-01-02T11:00:00Z');
    const now = Date.parse('2025-01-02T11:15:00Z');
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
    for (const [at, cap] of [[start, 1000], [end, 1200]]) {
      await cached('/coins/categories:' + at,
        [{ id: 'solana-ecosystem', market_cap: cap, updated_at: new Date(at) }], new Date(at));
    }
    assert.deepEqual(await computeMoves(db, now), { claims: 4, saved: 4 });
    const moves = (await db.query(`select c.statement, m.target, m."window", m.via from claim_moves m join claims c on c.id = m.claim_id order by 1, 2`)).rows;
    assert.deepEqual(moves, [
      { statement: 'macro', target: 'cat:solana-ecosystem', window: '1h', via: 'rates' },
      { statement: 'macro', target: 'coin:bitcoin', window: '1h', via: 'rates' },
      { statement: 'macro', target: 'coin:solana', window: '1h', via: 'rates' },
      { statement: 'timed', target: 'coin:solana', window: '1h', via: null },
    ]);
    const prices = (await db.query(`select m.target, m.start_price, m.end_price, m.pct_move, m.benchmark, m.benchmark_pct, m.data_source
      from claim_moves m join claims c on c.id = m.claim_id where c.statement = 'macro' order by m.target`)).rows;
    assert.deepEqual(prices, [
      { target: 'cat:solana-ecosystem', start_price: 1000, end_price: 1200, pct_move: 20, benchmark: 'solana', benchmark_pct: 120, data_source: 'coins' },
      { target: 'coin:bitcoin', start_price: 100, end_price: 110, pct_move: 10, benchmark: 'ethereum', benchmark_pct: -45, data_source: 'coins' },
      { target: 'coin:solana', start_price: 50, end_price: 110, pct_move: 120, benchmark: 'bitcoin', benchmark_pct: 10, data_source: 'coins' },
    ]);
    assert.equal((await computeMoves(db, now)).saved, 0, 'once per window');

    await db.query(`delete from claim_moves where claim_id = 1`);
    const racing = { query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('insert into claim_moves')) {
        await db.query(`update edges set retracted_at = now() where src_id = '1' and rel = 'about'`);
      }
      return db.query(sql, params);
    } } as unknown as typeof db;
    assert.equal((await computeMoves(racing, now)).saved, 0, 'edge retracted while prices loaded');
    assert.equal((await db.query(`select 1 from claim_moves where claim_id = 1`)).rowCount, 0);

    await db.query(`update edges set retracted_at = null where src_id = '1' and rel = 'about'`);
    const retracting = { query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('insert into claim_moves')) await db.query(`update claims set status = 'retracted' where id = 1`);
      return db.query(sql, params);
    } } as unknown as typeof db;
    assert.equal((await computeMoves(retracting, now)).saved, 0, 'claim retracted while prices loaded');
  } finally {
    await db.end();
    try {
      await admin.query(`drop schema ${schema} cascade`);
    } finally {
      await admin.end();
    }
  }
});

test('video claims get no moves', () => withSchema('moves_video', async (db) => {
  const SESSION = '00000000-0000-0000-0000-0000000000d1';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('moves-test', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name, meta) values ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","symbol":"SOL"}');
    insert into stream_sessions (id, source_id, video_id, started_at, status) values ('${SESSION}', 'moves-test', 'yt1', '2025-01-02T10:00:00Z', 'stopped');
    insert into videos (video_id, source_id, title, status, session_id) values ('yt1', 'moves-test', 'Talk', 'fetched', '${SESSION}');
    insert into episodes (id, source_id, kind, url, title, published_at, stream_session_id) values
      (1, 'moves-test', 'article', 'https://example.com/a', 'A', '2025-01-02T10:00:00Z', null),
      (2, 'moves-test', 'stream', 'https://example.com/v', 'V', '2025-01-02T10:00:00Z', '${SESSION}');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values
      (1, 1, 0, 'x', 0, 1, '2025-01-02T10:00:00Z'), (2, 2, 0, 'y', 0, 1, '2025-01-02T10:00:00Z');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values
      (1, 'arguments', 'v5', 't', '', 'episode', '1'), (2, 'arguments', 'video-v1', 't', '', 'window', '2:0');
    insert into claims (id, statement, certainty, first_said_at, call_id) values
      (1, 'article', 'likely', '2025-01-02T10:00:00Z', 1), (2, 'video', 'likely', '2025-01-02T10:00:00Z', 2);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
      ('claim', '1', 'about', 'entity', 'cg:solana'), ('claim', '2', 'about', 'entity', 'cg:solana'),
      ('claim', '1', 'evidenced_by', 'span', '1'), ('claim', '2', 'evidenced_by', 'span', '2');
  `);
  const start = Date.parse('2025-01-02T10:00:00Z');
  const end = Date.parse('2025-01-02T11:00:00Z');
  const now = Date.parse('2025-01-02T11:15:00Z');
  const recentFrom = now / 1000 - 86_400 + 600;
  for (const [coin, price] of [['bitcoin', 100], ['solana', 50], ['ethereum', 200]] as const) {
    await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, now())',
      [`/coins/${coin}/market_chart/range?vs_currency=usd&from=${recentFrom}&to=${now / 1000}`, JSON.stringify({ prices: [[start, price], [end, 110]] })]);
  }
  for (const [at, cap] of [[start, 1000], [end, 1200]]) {
    await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, $3)',
      ['/coins/categories:' + at, JSON.stringify([{ id: 'solana-ecosystem', market_cap: cap, updated_at: new Date(at) }]), new Date(at)]);
  }
  await computeMoves(db, now);
  const saved = (await db.query(`select distinct claim_id from claim_moves`)).rows.map((r) => String(r.claim_id));
  assert.deepEqual(saved, ['1'], 'only the article claim is measured');
}));

test('a move insert racing a committed retraction leaves no move', () => withSchema('moves_race', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('moves-test', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name, meta) values ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","symbol":"SOL"}');
    insert into episodes (id, source_id, kind, url, title, published_at) values (1, 'moves-test', 'article', 'https://example.com/a', 'A', '2025-01-02T10:00:00Z');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (1, 1, 0, 'x', 0, 1, '2025-01-02T10:00:00Z');
    insert into claims (id, statement, certainty, first_said_at) values (1, 'racing', 'likely', '2025-01-02T10:00:00Z');
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
      ('claim', '1', 'about', 'entity', 'cg:solana'), ('claim', '1', 'evidenced_by', 'span', '1');
  `);
  const start = Date.parse('2025-01-02T10:00:00Z');
  const end = Date.parse('2025-01-02T11:00:00Z');
  const now = Date.parse('2025-01-02T11:15:00Z');
  const recentFrom = now / 1000 - 86_400 + 600;
  for (const [coin, price] of [['bitcoin', 100], ['solana', 50]] as const) {
    await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, now())',
      [`/coins/${coin}/market_chart/range?vs_currency=usd&from=${recentFrom}&to=${now / 1000}`, JSON.stringify({ prices: [[start, price], [end, 110]] })]);
  }
  // A second connection retracts the claim (its trigger deletes moves, finding none yet) and holds the transaction
  // open until Postgres reports the insert waiting on its row lock, then commits. Without `for share` the insert never
  // waits, so the poll times out and the test fails.
  const retractor = await db.connect();
  try {
    const racing = { query: async (sql: string, params?: unknown[]) => {
      if (!sql.includes('insert into claim_moves')) return db.query(sql, params);
      await retractor.query('begin');
      await retractor.query(`update claims set status = 'retracted' where id = 1`);
      const insert = db.query(sql, params);
      const deadline = Date.now() + 5_000;
      for (;;) {
        // Inside a transaction Postgres caches the pg_stat_activity snapshot, so clear it before every poll.
        await retractor.query('select pg_stat_clear_snapshot()');
        const { rows } = await retractor.query(`select 1 from pg_stat_activity
          where pid <> pg_backend_pid() and datname = current_database() and wait_event_type = 'Lock'
            and query like '%insert into claim_moves%' and pg_backend_pid() = any(pg_blocking_pids(pid))`);
        if (rows.length) break;
        if (Date.now() > deadline) {
          await retractor.query('rollback');
          await insert.catch(() => {});
          throw new Error('claim_moves insert never blocked on the retraction');
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      await retractor.query('commit');
      return insert;
    } } as unknown as typeof db;
    await computeMoves(racing, now);
  } finally {
    retractor.release();
  }
  const { rows } = await db.query(`select count(*)::int as n from claim_moves where claim_id = 1`);
  assert.equal(rows[0].n, 0);
}));

test('a claim about a company org gets the move of its xStock, as a claim about the xStock does', () => withSchema('moves_org', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('moves-test', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name, meta) values
      ('cg:nvidia-xstock', 'asset', 'NVIDIA xStock', '{"coingecko_id":"nvidia-xstock","symbol":"NVDAX","platforms":{"solana":"Xsc9"}}'),
      ('o:nvidia', 'org', 'NVIDIA', '{"coingecko_stock_id":"nvidia-xstock"}');
    insert into episodes (id, source_id, kind, url, title, published_at) values (1, 'moves-test', 'article', 'https://example.com/a', 'A', '2025-01-02T10:00:00Z');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (1, 1, 0, 'x', 0, 1, '2025-01-02T10:00:00Z');
    insert into claims (id, statement, certainty, first_said_at) values
      (1, 'asset', 'likely', '2025-01-02T10:00:00Z'), (2, 'org', 'likely', '2025-01-02T10:00:00Z');
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
      ('claim', '1', 'about', 'entity', 'cg:nvidia-xstock'), ('claim', '2', 'about', 'entity', 'o:nvidia'),
      ('claim', '1', 'evidenced_by', 'span', '1'), ('claim', '2', 'evidenced_by', 'span', '1');
  `);
  const start = Date.parse('2025-01-02T10:00:00Z');
  const end = Date.parse('2025-01-02T11:00:00Z');
  const now = Date.parse('2025-01-02T11:15:00Z');
  const recentFrom = now / 1000 - 86_400 + 600;
  for (const [coin, price] of [['bitcoin', 100], ['nvidia-xstock', 50]] as const) {
    await db.query('insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, now())',
      [`/coins/${coin}/market_chart/range?vs_currency=usd&from=${recentFrom}&to=${now / 1000}`, JSON.stringify({ prices: [[start, price], [end, 110]] })]);
  }
  assert.deepEqual(await computeMoves(db, now), { claims: 2, saved: 2 });
  const moves = (await db.query(`select c.statement, m.target, m."window", m.pct_move, m.benchmark, m.benchmark_pct, m.via
    from claim_moves m join claims c on c.id = m.claim_id order by 1`)).rows;
  assert.deepEqual(moves, [
    { statement: 'asset', target: 'coin:nvidia-xstock', window: '1h', pct_move: 120, benchmark: 'bitcoin', benchmark_pct: 10, via: null },
    { statement: 'org', target: 'coin:nvidia-xstock', window: '1h', pct_move: 120, benchmark: 'bitcoin', benchmark_pct: 10, via: null },
  ]);
}));

test('a recently created claim with an old first_said_at still gets its elapsed moves measured', () => withSchema('moves_backfilled_x', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into entities (id, type, name, meta) values ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","symbol":"SOL"}');
    insert into episodes (id, source_id, kind, url, title, published_at) values
      (1, 'x', 'article', 'https://x.com/ann/status/1', 'Ann on X', '2025-01-02T10:00:00Z');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values
      (1, 1, 0, 'SOL to the moon', 0, 15, '2025-01-02T10:00:00Z');
    insert into claims (id, statement, certainty, first_said_at, created_at) values
      (1, 'backfilled', 'likely', '2025-01-02T10:00:00Z', '2025-01-22T11:00:00Z'),
      (2, 'stale', 'likely', '2025-01-02T10:00:00Z', '2025-01-02T10:00:00Z');
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
      ('claim', '1', 'about', 'entity', 'cg:solana'), ('claim', '2', 'about', 'entity', 'cg:solana'),
      ('claim', '1', 'evidenced_by', 'span', '1'), ('claim', '2', 'evidenced_by', 'span', '1');
  `);

  const now = Date.parse('2025-01-22T12:00:00Z');
  const dayMs = 86_400_000;
  const hourMs = 3_600_000;
  const start = Date.parse('2025-01-02T10:00:00Z');
  const end24h = start + dayMs;
  const end7d = start + 7 * dayMs;

  const cacheDay = async (coin: string, at: number, price: number) => {
    const day = Math.floor(at / dayMs) * dayMs;
    const from = Math.floor((day - hourMs) / 1000);
    const to = Math.floor((day + dayMs) / 1000);
    await db.query(
      `insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, $3)`,
      [`/coins/${coin}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`, JSON.stringify({ prices: [[at, price]] }), new Date(now)],
    );
  };
  await cacheDay('solana', start, 100);
  await cacheDay('solana', end24h, 110);
  await cacheDay('solana', end7d, 150);
  await cacheDay('bitcoin', start, 50000);
  await cacheDay('bitcoin', end24h, 52500);
  await cacheDay('bitcoin', end7d, 55000);
  await db.query(
    `insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, '[]', $2)`,
    [`/coins/categories:${Math.floor(now / (15 * 60_000)) * (15 * 60_000)}`, new Date(now)],
  );

  assert.deepEqual(await computeMoves(db, now), { claims: 1, saved: 2 });
  const moves = (await db.query(
    `select c.statement, m.target, m."window", m.pct_move, m.benchmark, m.benchmark_pct
     from claim_moves m join claims c on c.id = m.claim_id order by m."window"`,
  )).rows;
  assert.deepEqual(moves, [
    { statement: 'backfilled', target: 'coin:solana', window: '24h', pct_move: 10, benchmark: 'bitcoin', benchmark_pct: 5 },
    { statement: 'backfilled', target: 'coin:solana', window: '7d', pct_move: 50, benchmark: 'bitcoin', benchmark_pct: 10 },
  ]);
}));
