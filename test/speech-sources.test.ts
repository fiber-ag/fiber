import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySync, setSpeech, speechList, type SyncRequest, type SyncSession } from '../src/speech.ts';
import { buildStreamEpisodes } from '../src/pipeline/streams.ts';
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

test('uploads are offered only for channels switched on: dated 2026 on, pending or failed under 3 times, newest first, 5 at a time', async () => {
  await withSchema('sp_videos', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into videos (video_id, source_id, title, status, attempts, published_at, listed_at) values
      ('a', 'chan-on', 'A', 'pending', 0, null, '2026-11-05T00:00:00Z'),
      ('b', 'chan-on', 'B', 'pending', 0, '2026-11-01T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('c', 'chan-on', 'C', 'error', 2, '2026-11-02T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('d', 'chan-on', 'D', 'error', 3, '2026-10-01T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('e', 'chan-on', 'E', 'fetched', 0, '2026-10-01T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('f', 'chan-on', 'F', 'pending', 0, '2026-11-06T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('g', 'chan-on', 'G', 'pending', 0, '2026-11-07T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('h', 'chan-on', 'H', 'pending', 0, '2026-11-08T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('i', 'chan-on', 'I', 'pending', 0, '2025-12-31T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('j', 'chan-on', 'J', 'pending', 0, '2026-10-30T00:00:00Z', '2026-11-09T00:00:00Z'),
      ('x', 'chan-off', 'X', 'pending', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`);
    const at = (id: string, day: string) => ({ video_id: id, source_id: 'chan-on', url: `https://www.youtube.com/watch?v=${id}`, published_at: `2026-11-${day}T00:00:00.000Z` });
    assert.deepEqual((await applySync(db, sync())).videos, [at('h', '08'), at('g', '07'), at('f', '06'), at('c', '02'), at('b', '01')]);
  });
});

test('a video session lands as a fetched upload, spanned only once fetched, and a late retry changes nothing', async () => {
  await withSchema('sp_fetched', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into videos (video_id, source_id, title) values ('up1', 'chan-on', 'Validator economics - Greg Osuri (Akash)')`);
    assert.deepEqual((await applySync(db, sync([video({ segments: lines(1, 2) })]))).acked, { v1: 2 });
    assert.deepEqual(await buildStreamEpisodes(db), { episodes: 0, spans: 0 });
    assert.deepEqual((await db.query('select status, session_id from videos')).rows, [{ status: 'pending', session_id: null }]);

    const last = sync([video({ status: 'stopped', segments: lines(3, 3) })]);
    assert.deepEqual((await applySync(db, last)).acked, { v1: 3 });
    const s = (await db.query('select id, kind, status, started_at from stream_sessions')).rows[0];
    assert.deepEqual([s.kind, s.status, s.started_at], ['video', 'stopped', new Date('2026-11-01T12:00:00Z')]);
    assert.deepEqual((await db.query('select status, session_id, published_at, speaker_id, attempts from videos')).rows,
      [{ status: 'fetched', session_id: s.id, published_at: new Date('2026-11-01T12:00:00Z'), speaker_id: 'p:greg-osuri', attempts: 0 }]);
    assert.deepEqual((await db.query('select seq::int, windowed from stream_segments order by seq')).rows,
      [{ seq: 1, windowed: true }, { seq: 2, windowed: true }, { seq: 3, windowed: true }]);
    assert.deepEqual(await buildStreamEpisodes(db), { episodes: 1, spans: 1 });
    assert.deepEqual((await db.query(`select said_at from spans`)).rows, [{ said_at: new Date('2026-11-01T12:00:10Z') }]);

    await applySync(db, last);
    assert.equal((await db.query(`select count(*)::int as n from stream_sessions`)).rows[0].n, 1);
    assert.equal((await db.query(`select attempts from videos`)).rows[0].attempts, 0);
    assert.deepEqual((await applySync(db, sync())).videos, []);
  });
});

test('an upload captions fetched first keeps its captions session when the GPU box finishes it later', async () => {
  await withSchema('sp_race', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into stream_sessions (id, source_id, video_id, kind, status) values ('00000000-0000-0000-0000-00000000000c', 'chan-on', 'up1', 'video', 'stopped')`);
    await db.query(`insert into videos (video_id, source_id, title, status, session_id) values ('up1', 'chan-on', 'Talk', 'fetched', '00000000-0000-0000-0000-00000000000c')`);
    await applySync(db, sync([video({ status: 'stopped', segments: lines(1, 1) })]));
    await applySync(db, sync([video({ id: 'v2', status: 'error', error: 'x' })]));
    assert.deepEqual((await db.query('select status, session_id, attempts from videos')).rows,
      [{ status: 'fetched', session_id: '00000000-0000-0000-0000-00000000000c', attempts: 0 }]);
  });
});

test('a failed video session counts one attempt, and the upload is offered again until its third failure', async () => {
  await withSchema('sp_error', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into videos (video_id, source_id, title, published_at) values ('up1', 'chan-on', 'Talk', '2026-11-01')`);
    const fail = (id: string) => sync([video({ id, status: 'error', error: 'HTTP Error 403' })]);
    await applySync(db, fail('v1'));
    await applySync(db, fail('v1'));
    assert.deepEqual((await db.query('select status, attempts, error, session_id from videos')).rows,
      [{ status: 'error', attempts: 1, error: 'HTTP Error 403', session_id: null }]);
    assert.deepEqual((await applySync(db, fail('v2'))).videos.map((v) => v.video_id), ['up1']);
    assert.deepEqual((await applySync(db, fail('v3'))).videos, []);
    assert.equal((await db.query('select attempts from videos')).rows[0].attempts, 3);
  });
});

test('a refusal records its error but never advances polled_at, even replayed, and a not_live one keeps the last error', async () => {
  await withSchema('sp_polled', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into sources (id, kind, url, tier, speech, poll_error) values
      ('live-bad', 'stream', 'https://www.youtube.com/@bad/live', 2, true, null),
      ('live-quiet', 'stream', 'https://www.youtube.com/@quiet/live', 2, true, 'old error')`);
    const refused: SyncRequest['refused'] = [
      { source_id: 'live-on', reason: 'not_live', message: 'not live right now' },
      { source_id: 'live-quiet', reason: 'not_live', message: 'not live right now' },
      { source_id: 'live-bad', reason: 'error', message: 'is blocked in this region' }];
    await applySync(db, { host, sessions: [], refused });
    await applySync(db, { host, sessions: [], refused });
    const { rows } = await db.query(`select id, polled_at is not null as polled, poll_error from sources where kind = 'stream' order by id`);
    assert.deepEqual(rows, [
      { id: 'live-bad', polled: false, poll_error: 'is blocked in this region' },
      { id: 'live-off', polled: false, poll_error: null },
      { id: 'live-on', polled: false, poll_error: null },
      { id: 'live-quiet', polled: false, poll_error: 'old error' },
    ]);
  });
});

test('a sync stamps polled_at only for a live session in a non-error status; an error session records its error', async () => {
  await withSchema('sp_polled_scope', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into sources (id, kind, url, tier, speech, poll_error) values
      ('live-seen', 'stream', 'https://www.youtube.com/@seen/live', 2, true, 'old error'),
      ('live-err', 'stream', 'https://www.youtube.com/@err/live', 2, true, null),
      ('live-err-old', 'stream', 'https://www.youtube.com/@errold/live', 2, true, 'old error'),
      ('live-unseen', 'stream', 'https://www.youtube.com/@unseen/live', 2, true, 'old error')`);
    const live = (id: string, source_id: string, status: SyncSession['status'], error: string | null): SyncSession => ({ id, source_id,
      video_id: `v-${id}`, kind: 'live', status, error, started_at: '2026-12-10T11:00:00+00:00', model: 'm', diarization: false, segments: [], voices: [] });
    await applySync(db, { host, refused: [], sessions: [
      live('l1', 'live-seen', 'live', null), live('l2', 'live-err', 'error', 'stream ended unexpectedly'), live('l3', 'live-err-old', 'error', null)] });
    const { rows } = await db.query(`select id, polled_at is not null as polled, poll_error from sources where kind = 'stream' order by id`);
    assert.deepEqual(rows, [
      { id: 'live-err', polled: false, poll_error: 'stream ended unexpectedly' },
      { id: 'live-err-old', polled: false, poll_error: 'old error' },
      { id: 'live-off', polled: false, poll_error: null },
      { id: 'live-on', polled: false, poll_error: null },
      { id: 'live-seen', polled: true, poll_error: null },
      { id: 'live-unseen', polled: false, poll_error: 'old error' },
    ]);
  });
});

test('a healthy live session wins over an old error session for the same source in one sync', async () => {
  await withSchema('sp_polled_mixed', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into sources (id, kind, url, tier, speech, poll_error) values
      ('live-x', 'stream', 'https://www.youtube.com/@x/live', 2, true, null)`);
    const live = (id: string, status: SyncSession['status'], error: string | null): SyncSession => ({ id, source_id: 'live-x',
      video_id: `v-${id}`, kind: 'live', status, error, started_at: '2026-12-10T11:00:00+00:00', model: 'm', diarization: false, segments: [], voices: [] });
    const row = async () => (await db.query(`select polled_at is not null as polled, poll_error from sources where id = 'live-x'`)).rows[0];
    await applySync(db, { host, refused: [], sessions: [live('old', 'error', 'stream ended unexpectedly')] });
    assert.deepEqual(await row(), { polled: false, poll_error: 'stream ended unexpectedly' });
    await applySync(db, { host, refused: [], sessions: [live('old', 'error', 'stream ended unexpectedly'), live('new', 'live', null)] });
    assert.deepEqual(await row(), { polled: true, poll_error: null });
  });
});

test('a session that does not match its source is skipped', async () => {
  await withSchema('sp_skip', async (db) => {
    await db.query(SOURCES);
    await db.query(`insert into videos (video_id, source_id, title) values ('up1', 'chan-on', 'Talk')`);
    const res = await applySync(db, sync([video({ id: 'v1', source_id: 'chan-off' }), video({ id: 'v2', video_id: 'nope' }),
      video({ id: 'l1', kind: 'live', source_id: 'chan-on' })]));
    assert.deepEqual(res.acked, {});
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

test('speech switches only streams and YouTube channels, and lists each with what it is doing', async () => {
  await withSchema('sp_list', async (db) => {
    await db.query(SOURCES);
    await assert.rejects(setSpeech(db, 'feed', true), /feed is a rss source: speech applies only to streams and YouTube channels/);
    await assert.rejects(setSpeech(db, 'nope', true), /no source nope/);
    await db.query(`insert into videos (video_id, source_id, title) values ('up1', 'chan-on', 'Talk'), ('up2', 'chan-on', 'Talk'), ('old', 'chan-on', 'Talk')`);
    await db.query(`update videos set published_at = case video_id when 'old' then '2025-06-01'::timestamptz else '2026-11-01' end`);
    await applySync(db, sync([video({ id: 'l1', kind: 'live', source_id: 'live-on', video_id: 'liv' })]));
    const logs: string[] = [];
    console.log = (line: string) => logs.push(line);
    await speechList(db);
    assert.deepEqual(logs, [
      'live-off                     stream   off  no live session',
      'live-on                      stream   on   session live',
      'chan-off                     youtube  off  0 pending videos',
      'chan-on                      youtube  on   2 pending videos',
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
      await setSpeech(db, 'solana-foundation-yt', true);
      await seed(db);
      assert.deepEqual(await speech(), { 'bloomberg-live': false, 'yahoo-finance': true, 'solana-foundation-yt': true });
    } finally {
      globalThis.fetch = real;
    }
  });
});
