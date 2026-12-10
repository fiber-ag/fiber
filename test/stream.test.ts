import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { closedWindows, turnLines, windowStreams } from '../src/poll.ts';
import { buildMatcher } from '../src/triage.ts';
import { withSchema } from './schema.ts';
import { applySync, serveSpeech, stopStream, streamStatus, type SyncRequest, type SyncSession } from '../src/speech.ts';

const seg = (id: string, t0: number, text = id, speaker: string | null = null) => ({ id, t0, t1: t0 + 20, text, speaker });

test('a window closes only once the stream clock passes its end', () => {
  const pending = [seg('a', 0), seg('b', 30), seg('c', 60), seg('d', 95), seg('e', 120)];
  assert.deepEqual(
    closedWindows(pending, 140, false).map((w) => [w.t0, w.t1, w.segments.map((s) => s.id)]),
    [[0, 80, ['a', 'b', 'c']]],
  );
  assert.deepEqual(closedWindows(pending, 89, false), []);
});

test('a window body is one line per speaker turn, timed from the window start', () => {
  const segments = [seg('a', 100, 'Rates are on hold.', 'S1'), seg('b', 104.9, 'For now.', 'S1'),
    seg('c', 112, 'Is that priced?', 'S2'), seg('d', 175, 'Fully.', 'S1')];
  assert.equal(turnLines({ t0: 100, t1: 195, segments }),
    '[00:00 S1] Rates are on hold. For now.\n[00:12 S2] Is that priced?\n[01:15 S1] Fully.');
  assert.equal(turnLines({ t0: 0, t1: 40, segments: [seg('a', 0, 'One.'), seg('b', 20, 'Two.')] }), '[00:00] One. Two.');
});

test('a finished session flushes its open window', () => {
  const pending = [seg('a', 0), seg('d', 95), seg('e', 120)];
  assert.deepEqual(
    closedWindows(pending, 140, true).map((w) => w.segments.map((s) => s.id)),
    [['a'], ['d', 'e']],
  );
});

test('windowing a live session twice creates each window item once', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate stream_segments, stream_sessions, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources values ('bloomberg-live', 'stream', 'https://www.youtube.com/watch?v=vid', 2)`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin')`);
    const session = (await db.query(
      `insert into stream_sessions (source_id, video_id, started_at, status) values ('bloomberg-live', 'vid', '2026-12-04T14:00:00Z', 'live') returning id`,
    )).rows[0].id;
    await db.query(
      `insert into stream_segments (session_id, t0, t1, text, speaker) values
       ($1, 0, 20, 'Bitcoin is up', 'S1'), ($1, 20, 50, 'three percent today.', 'S1'), ($1, 61, 70, 'Says who?', 'S2'),
       ($1, 95.5, 120, 'Rates are on hold.', null), ($1, 186, 200, 'Next.', null)`,
      [session],
    );
    const match = buildMatcher([{ entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' }]);

    const replay = (await db.query(
      `insert into stream_sessions (source_id, video_id, started_at, status) values ('bloomberg-live', 'vid', '2026-12-05T09:00:00Z', 'stopped') returning id`,
    )).rows[0].id;
    await db.query(`insert into stream_segments (session_id, t0, t1, text) values ($1, 0, 20, 'A later session of the same video.')`, [replay]);

    await windowStreams(db, match);
    await windowStreams(db, match);

    const items = (await db.query(
      `select i.title, i.body, i.url, i.published_at, i.triage, array_agg(m.entity_id) filter (where m.entity_id is not null) as mentions
       from items i left join item_mentions m on m.item_id = i.id group by i.id order by i.published_at`,
    )).rows;
    assert.deepEqual(items, [
      { title: 'Bloomberg Live 14:00-14:01 UTC', body: '[00:00 S1] Bitcoin is up three percent today.\n[01:01 S2] Says who?', url: 'https://www.youtube.com/watch?v=vid&t=0',
        published_at: new Date('2026-12-04T14:00:00Z'), triage: 'in', mentions: ['cg:bitcoin'] },
      { title: 'Bloomberg Live 14:01-14:02 UTC', body: '[00:00] Rates are on hold.', url: 'https://www.youtube.com/watch?v=vid&t=95',
        published_at: new Date('2026-12-04T14:01:35.500Z'), triage: 'out', mentions: null },
      { title: 'Bloomberg Live 09:00-09:00 UTC', body: '[00:00] A later session of the same video.', url: 'https://www.youtube.com/watch?v=vid&t=0',
        published_at: new Date('2026-12-05T09:00:00Z'), triage: 'out', mentions: null },
    ]);
    assert.deepEqual((await db.query('select stream_session_id, count(*)::int from items group by 1 order by 2 desc')).rows,
      [{ stream_session_id: session, count: 2 }, { stream_session_id: replay, count: 1 }]);
    const pending = (await db.query('select text from stream_segments where not windowed')).rows;
    assert.deepEqual(pending, [{ text: 'Next.' }]);
  } finally {
    await db.end();
  }
});

const host = { profile: 'balanced', device: 'cuda', asr: 'faster-whisper large-v3-turbo int8_float16',
  diarization: 'pyannote/speaker-diarization-3.1', active_sessions: 1, capacity: 2, rtf: 0.31 };
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) =>
  ({ seq: from + i, t0: (from + i) * 10, t1: (from + i) * 10 + 5, text: `line ${from + i}`, speaker: 'S1' }));
const remote = (over: Partial<SyncSession> = {}): SyncSession => ({ id: 'r1', source_id: 'bloomberg-live', video_id: 'vid', kind: 'live',
  status: 'live', error: null, started_at: '2026-12-04T14:00:00+00:00', model: 'm', diarization: true, segments: [], voices: [], ...over });
const sync = (sessions: SyncSession[], refused: SyncRequest['refused'] = []): SyncRequest => ({ host, sessions, refused });
const SOURCES = `insert into sources (id, kind, url, tier, speech) values
  ('quiet', 'stream', 'https://www.youtube.com/@quiet/live', 2, true),
  ('bloomberg-live', 'stream', 'https://www.youtube.com/@markets/live', 2, true),
  ('yahoo-finance', 'stream', 'https://www.youtube.com/@YahooFinance/live', 1, true),
  ('feed', 'rss', 'https://example.com/feed', 1, false)`;

test('a sync records a new session for its source, stores its segments and voices, and acks the highest seq', async () => {
  await withSchema('sync_new', async (db) => {
    await db.query(SOURCES);
    const res = await applySync(db, sync([remote({ segments: lines(1, 3), voices: [{ speaker: 'S1', n: 4, embedding: [1, 0, 0] }] })]));
    assert.deepEqual(res, {
      acked: { r1: 3 },
      streams: [
        { source_id: 'yahoo-finance', url: 'https://www.youtube.com/@YahooFinance/live' },
        { source_id: 'bloomberg-live', url: 'https://www.youtube.com/@markets/live' },
        { source_id: 'quiet', url: 'https://www.youtube.com/@quiet/live' },
      ],
      videos: [],
      stop: [],
    });
    assert.deepEqual((await db.query('select source_id, video_id, status, started_at, asr_model, remote_id, last_seq::int from stream_sessions')).rows,
      [{ source_id: 'bloomberg-live', video_id: 'vid', status: 'live', started_at: new Date('2026-12-04T14:00:00Z'), asr_model: 'm', remote_id: 'r1', last_seq: 3 }]);
    assert.deepEqual((await db.query('select seq::int, t0, text, speaker from stream_segments order by seq')).rows,
      [{ seq: 1, t0: 10, text: 'line 1', speaker: 'S1' }, { seq: 2, t0: 20, text: 'line 2', speaker: 'S1' }, { seq: 3, t0: 30, text: 'line 3', speaker: 'S1' }]);
    assert.deepEqual((await db.query('select label, embedding, n from session_voices')).rows, [{ label: 'S1', embedding: [1, 0, 0], n: 4 }]);
    const h = (await db.query('select health from speech_host')).rows[0].health;
    assert.deepEqual(h, { ...host, refused: [] });
  });
});

test('a retried sync changes nothing, and a later batch acks past the earlier one', async () => {
  await withSchema('sync_retry', async (db) => {
    await db.query(SOURCES);
    const first = sync([remote({ segments: lines(1, 3), voices: [{ speaker: 'S1', n: 4, embedding: [1, 0, 0] }] })]);
    await applySync(db, first);
    const snapshot = async () => (await db.query(
      `select s.id, s.status, s.last_seq::int, (select count(*)::int from stream_segments) as segments,
              (select json_agg(v.updated_at) from session_voices v) as voices from stream_sessions s`)).rows;
    const before = await snapshot();
    assert.deepEqual((await applySync(db, first)).acked, { r1: 3 });
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await applySync(db, sync([remote({ segments: lines(4, 5) })]))).acked, { r1: 5 });
    assert.equal((await db.query('select count(*)::int as n from stream_sessions')).rows[0].n, 1);
  });
});

test('a final status lands with its last segment, and a late retry of an older batch never reopens the session', async () => {
  await withSchema('sync_final', async (db) => {
    await db.query(SOURCES);
    await applySync(db, sync([remote({ segments: lines(1, 2) })]));
    const live = sync([remote({ segments: lines(3, 3) })]);
    assert.deepEqual((await applySync(db, sync([remote({ status: 'stopped', segments: lines(3, 4) })]))).acked, { r1: 4 });
    assert.deepEqual((await db.query('select status, last_seq::int from stream_sessions')).rows, [{ status: 'stopped', last_seq: 4 }]);
    await applySync(db, live);
    assert.deepEqual((await db.query('select status, last_seq::int from stream_sessions')).rows, [{ status: 'stopped', last_seq: 4 }]);
    assert.deepEqual((await db.query('select seq::int from stream_segments order by seq')).rows.map((r) => r.seq), [1, 2, 3, 4]);
  });
});

test('a session for an unknown source is skipped and the rest of the sync is stored', async () => {
  await withSchema('sync_unknown', async (db) => {
    await db.query(SOURCES);
    const logs: string[] = [];
    console.log = (line: string) => logs.push(line);
    const res = await applySync(db, sync([
      remote({ id: 'r0', source_id: 'gone', segments: lines(1, 1) }),
      remote({ id: 'r9', source_id: 'feed', segments: lines(1, 1) }),
      remote({ segments: lines(1, 1) }),
    ], [{ source_id: 'quiet', reason: 'not_live', message: 'https://www.youtube.com/@quiet/live is not live: not_live' }]));
    assert.deepEqual(res.acked, { r1: 1 });
    assert.deepEqual(logs.filter((l) => l.includes('skipped')), [
      'speech: skipped session r0: gone is not a stream source',
      'speech: skipped session r9: feed is not a stream source',
    ]);
    assert.deepEqual((await db.query('select remote_id from stream_sessions')).rows, [{ remote_id: 'r1' }]);
    assert.deepEqual((await db.query('select health from speech_host')).rows[0].health.refused,
      [{ source_id: 'quiet', reason: 'not_live', message: 'https://www.youtube.com/@quiet/live is not live: not_live' }]);
  });
});

test('stream stop asks the GPU box to stop a running session until it reports it stopped', async () => {
  await withSchema('sync_stop', async (db) => {
    await db.query(SOURCES);
    await applySync(db, sync([remote(), remote({ id: 'r2', source_id: 'quiet' })]));
    const id = (await db.query(`select id from stream_sessions where remote_id = 'r2'`)).rows[0].id;
    await stopStream(db, id);
    await assert.rejects(stopStream(db, '00000000-0000-0000-0000-000000000000'), /no remote stream session/);
    assert.deepEqual((await applySync(db, sync([]))).stop, ['r2']);
    assert.deepEqual((await applySync(db, sync([remote({ id: 'r2', source_id: 'quiet', status: 'stopped' })]))).stop, []);
  });
});

test('stream status shows how long ago the GPU box synced, what it refused, and each session', async () => {
  await withSchema('sync_status', async (db) => {
    const logs: string[] = [];
    console.log = (line: string) => logs.push(line);
    await streamStatus(db);
    await db.query(SOURCES);
    await applySync(db, sync([remote({ segments: lines(1, 2) })], [{ source_id: 'yahoo-finance', reason: 'full', message: '1 sessions use the GPU; measured capacity is 1' }]));
    await db.query(`update speech_host set seen_at = now() - interval '42 s'`);
    logs.length = 0;
    await streamStatus(db);
    const id = (await db.query('select id from stream_sessions')).rows[0].id;
    assert.deepEqual(logs, [
      'speech: last heard 42 s ago; profile balanced, faster-whisper large-v3-turbo int8_float16 on cuda, diarization on; 1 live of 2 it can carry (rtf 0.31)',
      '  yahoo-finance: full: 1 sessions use the GPU; measured capacity is 1',
      'speech on: bloomberg-live, quiet, yahoo-finance (`fiber speech list`)',
      `${id} bloomberg-live vid live     started 2026-12-04 14:00  seq 2  2 segments (2 pending)  m`,
    ]);
  });
});

test('the sync endpoint needs the bearer token and a well-formed body', async () => {
  await withSchema('sync_http', async (db) => {
    await db.query(SOURCES);
    const server = await serveSpeech(db, 0, 'secret');
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/speech/sync`;
    const post = (auth: string, body: unknown) => fetch(url, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      assert.equal((await post('Bearer wrong', sync([]))).status, 401);
      assert.equal((await post('', sync([]))).status, 401);
      const bad = await post('Bearer secret', { ...sync([]), host: { ...host, capacity: 'two' } });
      assert.deepEqual([bad.status, await bad.json()], [400, { error: 'host.capacity: expected a non-negative integer' }]);
      const ok = await post('Bearer secret', sync([remote({ segments: lines(1, 2) })]));
      assert.equal(ok.status, 200);
      assert.deepEqual((await ok.json()).acked, { r1: 2 });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
