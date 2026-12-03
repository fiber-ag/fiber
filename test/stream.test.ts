import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { closedWindows, windowStreams } from '../src/poll.ts';
import { buildMatcher } from '../src/triage.ts';

const seg = (id: string, t0: number, text = id) => ({ id, t0, t1: t0 + 20, text });

test('a window closes only once the stream clock passes its end', () => {
  const pending = [seg('a', 0), seg('b', 30), seg('c', 60), seg('d', 95), seg('e', 120)];
  assert.deepEqual(
    closedWindows(pending, 140, false).map((w) => [w.t0, w.t1, w.segments.map((s) => s.id)]),
    [[0, 80, ['a', 'b', 'c']]],
  );
  assert.deepEqual(closedWindows(pending, 89, false), []);
});

test('a finished session flushes its open window', () => {
  const pending = [seg('a', 0), seg('d', 95), seg('e', 120)];
  assert.deepEqual(
    closedWindows(pending, 140, true).map((w) => w.segments.map((s) => s.id)),
    [['a'], ['d', 'e']],
  );
});

test('windowing a live session twice creates each window item once', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin')`);
    const session = (await db.query(
      `insert into stream_sessions (source_id, video_id, started_at, status) values ('bloomberg-live', 'vid', '2026-12-04T14:00:00Z', 'live') returning id`,
    )).rows[0].id;
    await db.query(
      `insert into stream_segments (session_id, t0, t1, text) values
       ($1, 0, 20, 'Bitcoin is up'), ($1, 20, 50, 'three percent today.'), ($1, 95.5, 120, 'Rates are on hold.'), ($1, 186, 200, 'Next.')`,
      [session],
    );
    const match = buildMatcher([{ entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' }]);

    await windowStreams(db, match);
    await windowStreams(db, match);

    const items = (await db.query(
      `select i.title, i.body, i.url, i.published_at, i.triage, array_agg(m.entity_id) filter (where m.entity_id is not null) as mentions
       from items i left join item_mentions m on m.item_id = i.id group by i.id order by i.published_at`,
    )).rows;
    assert.deepEqual(items, [
      { title: 'Bloomberg Live 14:00-14:00 UTC', body: 'Bitcoin is up three percent today.', url: 'https://www.youtube.com/watch?v=vid&t=0',
        published_at: new Date('2026-12-04T14:00:00Z'), triage: 'in', mentions: ['cg:bitcoin'] },
      { title: 'Bloomberg Live 14:01-14:02 UTC', body: 'Rates are on hold.', url: 'https://www.youtube.com/watch?v=vid&t=95',
        published_at: new Date('2026-12-04T14:01:35.500Z'), triage: 'out', mentions: null },
    ]);
    const pending = (await db.query('select text from stream_segments where not windowed')).rows;
    assert.deepEqual(pending, [{ text: 'Next.' }]);
  } finally {
    await db.end();
  }
});
