import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { articleSpans, buildArticleEpisodes, MAX_SPANS } from '../src/pipeline/episodes.ts';
import { withSchema } from './schema.ts';

test('articleSpans: title is span 0, then paragraphs, long ones split at sentence ends, offsets index the joined text', () => {
  const long = 'One. '.repeat(150).trim();
  const spans = articleSpans('Fed holds', 'First para.\n\nSecond para.\n\n' + long);
  const joined = 'Fed holds\n\nFirst para.\n\nSecond para.\n\n' + long;
  assert.deepEqual(spans.slice(0, 3).map((s) => s.text), ['Fed holds', 'First para.', 'Second para.']);
  for (const s of spans) assert.equal(joined.slice(s.char_start, s.char_end), s.text);
  assert.ok(spans.slice(3).every((s) => s.text.length <= 600 && s.text.endsWith('.')));
  assert.equal(articleSpans('t', 'x\n\n'.repeat(100)).length, MAX_SPANS);
});

test('buildArticleEpisodes makes one episode per triaged-in article, is idempotent, and records mentions per span', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'episodes_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values
        ('s-rss', 'rss', 'https://example.com/feed', 1),
        ('s-tre', 'treasury', 'https://example.com/tre', 1);
      insert into stream_sessions (id, source_id, video_id, status)
        values ('00000000-0000-0000-0000-000000000001', 's-rss', 'v', 'live');
      insert into items (id, source_id, url, title, body, published_at, triage, story_of, stream_session_id) values
        ('a1', 's-rss', 'https://example.com/a1', 'Markets update', E'Powell said rate cut ahead. ' || repeat('Macro analysts noted shifting expectations across treasury desks. ', 3) || E'\n\nSOL rallied. ' || repeat('Spot desks saw steady institutional flows throughout the morning. ', 3), '2026-12-01T10:00:00Z', 'in', null, null),
        ('a2', 's-rss', 'https://example.com/a2', 'Out', 'Powell', null, 'out', null, null),
        ('a3', 's-rss', 'https://example.com/a3', 'Dupe', 'Powell', null, 'in', 'a1', null),
        ('w1', 's-rss', 'https://example.com/w1', 'Window', 'Powell', null, 'in', null, '00000000-0000-0000-0000-000000000001'),
        ('t1', 's-tre', 'https://example.com/t1', 'Treasury', 'Powell', null, 'in', null, null);
      insert into entities (id, type, name) values
        ('p:powell', 'person', 'Powell'), ('t:rates', 'topic', 'Rates'), ('cg:solana', 'asset', 'Solana');
      insert into entity_aliases (entity_id, alias, mode) values
        ('p:powell', 'Powell', 'word_ci'), ('t:rates', 'rate cut', 'word_ci'), ('cg:solana', 'SOL', 'word_ci');
    `);
    await db.query(`
      create function reject_poison() returns trigger language plpgsql as $$
        begin if new.text like '%POISON%' then raise exception 'poisoned span'; end if; return new; end $$;
      create trigger spans_poison before insert on spans for each row execute function reject_poison();
      insert into items (id, source_id, url, title, body, triage, ingested_at) values
        ('a0', 's-rss', 'https://example.com/a0', 'Broken', 'POISON ' || repeat('x', 300), 'in', '2000-01-01');
    `);
    const errors: string[] = [];
    const logError = console.error;
    console.error = (msg: string) => { errors.push(msg); };
    try {
      assert.deepEqual(await buildArticleEpisodes(db), { episodes: 1, spans: 3 }, 'the failing article does not stop the next one');
    } finally {
      console.error = logError;
    }
    assert.deepEqual(errors, ['episodes: a0: poisoned span']);
    assert.equal((await db.query(`select 1 from episode_items where item_id = 'a0'`)).rowCount, 0, 'the failed article left no partial episode');
    assert.equal((await db.query('select 1 from episodes')).rowCount, 1);
    await db.query(`drop trigger spans_poison on spans; delete from items where id = 'a0'`);
    assert.deepEqual(await buildArticleEpisodes(db), { episodes: 0, spans: 0 });
    const rows = (await db.query(`select s.ord, array_agg(m.entity_id order by m.entity_id) ids from spans s join span_mentions m on m.span_id = s.id group by s.ord order by s.ord`)).rows;
    assert.deepEqual(rows, [{ ord: 1, ids: ['p:powell', 't:rates'] }, { ord: 2, ids: ['cg:solana'] }]);
    assert.equal((await db.query(`select said_at from spans limit 1`)).rows[0].said_at.toISOString(), '2026-12-01T10:00:00.000Z');
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});

test('buildArticleEpisodes with maxAgeDays skips articles published before the cutoff', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'episodes_age_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
      insert into items (id, source_id, url, title, body, published_at, triage) values
        ('new', 's-rss', 'https://example.com/new', 'Fresh', 'Body. ' || repeat('x', 300), now() - interval '1 day', 'in'),
        ('old', 's-rss', 'https://example.com/old', 'Stale', 'Body. ' || repeat('x', 300), now() - interval '30 days', 'in');`);
    assert.equal((await buildArticleEpisodes(db, { maxAgeDays: 7 })).episodes, 1);
    assert.deepEqual((await db.query('select title from episodes')).rows.map((r) => r.title), ['Fresh']);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});

test('article episodes skip sources that have videos', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'episodes_video_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1), ('s-yt', 'rss', 'https://example.com/yt', 2);
      insert into videos (video_id, source_id, title) values ('v1', 's-yt', 'Talk');
      insert into items (id, source_id, url, title, body, published_at, triage) values
        ('a', 's-rss', 'https://example.com/a', 'Article', repeat('Body. ', 100), now(), 'in'),
        ('y', 's-yt', 'https://example.com/y', 'Video item', 'Body.', now(), 'in');`);
    assert.equal((await buildArticleEpisodes(db)).episodes, 1);
    assert.deepEqual((await db.query('select title from episodes')).rows.map((r) => r.title), ['Article']);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});

test('episodes skip headline-only rss and coingecko items', () => withSchema('episodes_short', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('s-rss', 'rss', 'https://example.com/feed', 1),
      ('s-cg', 'coingecko', 'https://example.com/cg', 1)`);
  await db.query(`
    insert into items (id, source_id, url, title, body, triage) values
      ('short-rss', 's-rss', 'https://example.com/short-rss', 'Short RSS', $1, 'in'),
      ('short-cg', 's-cg', 'https://example.com/short-cg', 'Short CG', $1, 'in'),
      ('long-rss', 's-rss', 'https://example.com/long-rss', 'Long RSS', $2, 'in')`,
    ['x'.repeat(120), 'y'.repeat(800)]);
  const r = await buildArticleEpisodes(db);
  assert.equal(r.episodes, 1);
  assert.deepEqual((await db.query('select title from episodes')).rows.map((row) => row.title), ['Long RSS']);
}));

test('telegram items are exempt', () => withSchema('episodes_tg', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('s-tg', 'telegram', 'https://t.me/example', 1)`);
  await db.query(`
    insert into items (id, source_id, url, title, body, triage) values
      ('tg1', 's-tg', 'https://t.me/example/1', 'Breaking alert', $1, 'in')`,
    ['z'.repeat(120)]);
  const r = await buildArticleEpisodes(db);
  assert.equal(r.episodes, 1);
  assert.deepEqual((await db.query('select title from episodes')).rows.map((row) => row.title), ['Breaking alert']);
}));
