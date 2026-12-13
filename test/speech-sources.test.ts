import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySync, setSpeech, speechList, type SyncRequest, type SyncSession } from '../src/speech.ts';
import { seed } from '../src/registry.ts';
import { withSchema } from './schema.ts';

const host = { profile: 'light', device: 'cuda', asr: 'fake', diarization: null, active_sessions: 0, capacity: null, rtf: null };
const sync = (sessions: SyncSession[] = []): SyncRequest => ({ host, sessions, refused: [] });
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) =>
  ({ seq: from + i, t0: (from + i) * 10, t1: (from + i) * 10 + 5, text: `line ${from + i}`, speaker: 'S1' }));
const video = (over: Partial<SyncSession> = {}): SyncSession => ({ id: 'v1', source_id: 'chan-on', video_id: 'up1', kind: 'video',
  status: 'live', error: null, started_at: '2026-11-01T12:00:00+00:00', model: 'm', diarization: true, segments: [], voices: [], ...over });
const CHANNEL = 'https://www.youtube.com/feeds/videos.xml?channel_id=';
const SOURCES = `insert into sources (id, kind, url, tier, speech) values
  ('live-on', 'stream', 'https://www.youtube.com/@on/live', 2, true),
  ('live-off', 'stream', 'https://www.youtube.com/@off/live', 1, false),
  ('chan-on', 'rss', '${CHANNEL}UCon', 2, true),
  ('chan-off', 'rss', '${CHANNEL}UCoff', 2, false),
  ('feed', 'rss', 'https://example.com/feed', 1, false)`;

test('only streams switched on are offered, in tier then id order', async () => {
  await withSchema('sp_streams', async (db) => {
    await db.query(SOURCES);
    assert.deepEqual((await applySync(db, sync())).streams, [{ source_id: 'live-on', url: 'https://www.youtube.com/@on/live' }]);
    await setSpeech(db, 'live-off', true);
    assert.deepEqual((await applySync(db, sync())).streams.map((s) => s.source_id), ['live-off', 'live-on']);
  });
});

test('no video is offered and no video session is taken: recorded videos run on the stream box', async () => {
  await withSchema('sp_skip', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into videos (video_id, source_id, title, published_at) values ('up1', 'chan-on', 'Talk', '2026-11-01')`);
    const res = await applySync(db, sync([video({ id: 'v1', status: 'stopped', segments: lines(1, 1) }), video({ id: 'l1', kind: 'live', source_id: 'chan-on' })]));
    assert.deepEqual([res.acked, res.videos], [{}, []]);
    assert.equal((await db.query('select count(*)::int as n from stream_sessions')).rows[0].n, 0);
    assert.deepEqual((await db.query('select status, session_id from videos')).rows, [{ status: 'pending', session_id: null }]);
  });
});

test('switching a stream off stops its live session; its last segments are still stored', async () => {
  await withSchema('sp_off', async (db) => {
    await db.query(SOURCES);
    const live = (over: Partial<SyncSession> = {}) => video({ id: 'l1', kind: 'live', source_id: 'live-on', video_id: 'liv', ...over });
    await applySync(db, sync([live({ segments: lines(1, 1) })]));
    assert.deepEqual((await applySync(db, sync())).stop, []);
    await setSpeech(db, 'live-on', false);
    const res = await applySync(db, sync());
    assert.deepEqual([res.stop, res.streams], [['l1'], []]);
    assert.deepEqual((await applySync(db, sync([live({ status: 'stopped', segments: lines(2, 2) })]))).acked, { l1: 2 });
    assert.deepEqual((await applySync(db, sync())).stop, []);
  });
});

test('speech switches only live streams, and lists each with what it is doing', async () => {
  await withSchema('sp_list', async (db) => {
    await db.query(SOURCES);
    await assert.rejects(setSpeech(db, 'feed', true), /feed is a rss source: speech applies only to live streams/);
    await assert.rejects(setSpeech(db, 'chan-off', true), /chan-off is a rss source: speech applies only to live streams/);
    await assert.rejects(setSpeech(db, 'nope', true), /no source nope/);
    await applySync(db, sync([video({ id: 'l1', kind: 'live', source_id: 'live-on', video_id: 'liv' })]));
    const logs: string[] = [];
    console.log = (line: string) => logs.push(line);
    await speechList(db);
    assert.deepEqual(logs, [
      'live-off                     off  no live session',
      'live-on                      on   session live',
    ]);
  });
});

test('seeding keeps an operator toggle and switches new streams on', async () => {
  await withSchema('sp_seed', async (db) => {
    const real = globalThis.fetch;
    process.env.COINGECKO_API_KEY ??= 'test';
    globalThis.fetch = (async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      await seed(db);
      const speech = async () => Object.fromEntries((await db.query(
        `select id, speech from sources where id in ('bloomberg-live', 'yahoo-finance', 'solana-foundation-yt')`)).rows.map((r) => [r.id, r.speech]));
      assert.deepEqual(await speech(), { 'bloomberg-live': true, 'yahoo-finance': true, 'solana-foundation-yt': false });
      await setSpeech(db, 'bloomberg-live', false);
      await seed(db);
      assert.deepEqual(await speech(), { 'bloomberg-live': false, 'yahoo-finance': true, 'solana-foundation-yt': false });
    } finally {
      globalThis.fetch = real;
    }
  });
});

test('speech sync drops a retired stream, and stops it if it is on air', () => withSchema('speech_retired', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier, speech, retired_at) values
    ('live-gone', 'stream', 'https://www.youtube.com/@gone/live', 2, true, now())`);
  await db.query(`insert into stream_sessions (source_id, video_id, kind, status, remote_id) values ('live-gone', 'v', 'live', 'live', 'r-gone')`);
  const r = await applySync(db, sync());
  assert.deepEqual([r.streams, r.videos, r.stop], [[], [], ['r-gone']]);
}));
