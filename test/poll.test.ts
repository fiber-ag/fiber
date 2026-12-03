import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { ingest } from '../src/poll.ts';
import { buildMatcher } from '../src/triage.ts';
import type { FeedItem } from '../src/rss.ts';

test('ingesting the same items twice leaves the same rows', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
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
