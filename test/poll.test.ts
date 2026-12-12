import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { createServer } from 'node:http';
import { backoffUntil, ingest, pollOnce } from '../src/poll.ts';
import { withSchema } from './schema.ts';
import { buildMatcher } from '../src/triage.ts';
import type { FeedItem } from '../src/rss.ts';

test('ingesting the same items twice leaves the same rows', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('test', 'rss', 'https://example.com/rss', 1)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin')`);
    const match = buildMatcher([{ entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' }]);
    const items: FeedItem[] = [
      { url: 'https://example.com/a', title: 'Bitcoin breaks out', body: '', published_at: new Date('2026-12-01T00:00:00Z') },
      { url: 'https://example.com/b?utm_source=x', title: 'Weather report', body: 'rain', published_at: null },
    ];

    assert.deepEqual(await ingest(db, 'test', items, match), { fetched: 2, inserted: 2, triagedIn: 1 });
    assert.deepEqual(await ingest(db, 'test', items, match), { fetched: 2, inserted: 0, triagedIn: 0 });

    const counts = (await db.query(
      `select (select count(*) from items)::int as items, (select count(*) from item_mentions)::int as mentions,
              (select count(*) from items where triage = 'in')::int as triaged_in`,
    )).rows[0];
    assert.deepEqual(counts, { items: 2, mentions: 1, triaged_in: 1 });
  } finally {
    await db.end();
  }
});

test('backoff waits what Retry-After asks, else doubles from a minute up to an hour', () => {
  const now = Date.parse('2026-12-10T11:00:00Z');
  assert.equal(backoffUntil(now, 1, '120'), now + 120_000);
  assert.equal(backoffUntil(now, 1, 'Thu, 10 Dec 2026 11:30:00 GMT'), Date.parse('2026-12-10T11:30:00Z'));
  assert.equal(backoffUntil(now, 1, null), now + 60_000);
  assert.equal(backoffUntil(now, 3, null), now + 240_000);
  assert.equal(backoffUntil(now, 10, 'soon'), now + 3_600_000);
});

test('backoff honors a valid Retry-After up to a day and ignores malformed ones', () => {
  const now = Date.parse('2026-12-10T11:00:00Z');
  const half = Date.parse('2026-12-10T11:30:00Z');
  assert.equal(backoffUntil(now, 1, '0'), now);
  assert.equal(backoffUntil(now, 1, '7200'), now + 7_200_000);
  assert.equal(backoffUntil(now, 1, '172800'), now + 86_400_000);
  assert.equal(backoffUntil(now, 1, '9'.repeat(400)), now + 86_400_000);
  assert.equal(backoffUntil(now, 1, 'Sat, 12 Dec 2026 11:00:00 GMT'), now + 86_400_000);
  assert.equal(backoffUntil(now, 1, 'Thu, 10 Dec 2026 10:00:00 GMT'), now);
  assert.equal(backoffUntil(now, 1, 'Thursday, 10-Dec-26 11:30:00 GMT'), half);
  assert.equal(backoffUntil(now, 1, 'Thu Dec 10 11:30:00 2026'), half);
  for (const bad of ['-5', '1.5', '1e3', ' 120', '120s', '0x10', '', 'soon', '2026-12-10T11:30:00Z',
    'Thu, 10 Dec 2026 11:30:00 +0000', 'Thu, 31 Feb 2026 11:30:00 GMT', 'Fri, 10 Dec 2026 11:30:00 GMT', 'Thu, 10 Dec 2026 25:30:00 GMT']) {
    assert.equal(backoffUntil(now, 2, bad), now + 120_000, bad);
  }
});

test('a feed answering 429 with Retry-After: 600 is skipped at +61s and polled again at +601s', () => withSchema('poll_backoff', async (db) => {
  const origApifyToken = process.env.APIFY_TOKEN;
  delete process.env.APIFY_TOKEN;
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.writeHead(429, { 'retry-after': '600' }).end('slow down'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/rss`;
    await db.query(`insert into sources (id, kind, url, tier) values ('limited', 'rss', $1, 1)`, [url]);
    const t0 = Date.parse('2026-12-10T11:00:00Z');
    await pollOnce(db, () => t0);
    assert.equal(hits, 1);
    await pollOnce(db, () => t0 + 61_000);
    assert.equal(hits, 1);
    await pollOnce(db, () => t0 + 601_000);
    assert.equal(hits, 2);
    const { rows } = await db.query(`select poll_error, polled_at is not null as polled from sources where id = 'limited'`);
    assert.deepEqual(rows, [{ poll_error: 'HTTP 429', polled: true }]);
  } finally {
    server.close();
    if (origApifyToken === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = origApifyToken;
  }
}));

test('pollOnce does not fetch a retired source', () => withSchema('poll_retired', async (db) => {
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/rss+xml' }).end('<rss><channel></channel></rss>'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/rss`;
    await db.query(`insert into sources (id, kind, url, tier, retired_at) values ('gone', 'rss', $1, 1, now())`, [url]);
    await pollOnce(db);
    assert.equal(hits, 0);
  } finally {
    server.close();
  }
}));
