import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyBatch, BatchRejected, boxAuth, boxHealth, knownVoices, loadPlan, parseBatch, type IngestBatch } from '../web/lib/box.ts';
import { assignSpeakers } from '../src/pipeline/speaker.ts';
import { adoptCards, cardFor, cropBox } from '../src/pipeline/cards.ts';
import { pendingWindows } from '../src/pipeline/run.ts';
import { addLink } from '../src/videos/links.ts';
import sharp from 'sharp';
import { matchVoices, storeVoiceprints } from '../src/pipeline/voiceprints.ts';
import { enrich } from '../src/enrich.ts';
import { pendingAvatars } from '../src/avatar.ts';
import { withSchema } from './schema.ts';

const SID = '11111111-1111-4111-8111-111111111111';
const turn = (seq: number, text = `line ${seq}`, session_id = SID) => ({ session_id, seq, t0: seq, t1: seq + 1, speaker_id: 'S1', text });
const session = (over: Partial<IngestBatch['sessions'][number]> = {}) => ({
  id: SID, source_id: 'yt', video_id: 'v1', status: 'live' as const, started_at: '2026-12-01T10:00:00Z', ended_at: null, error: null, asr_model: 'm', ...over,
});
const speaker = (over: Partial<IngestBatch['speakers'][number]> = {}) => ({
  session_id: SID, speaker_id: 'S1', merged_into: null, name: null, role: null, name_source: null, confidence: null, evidence: null, ...over,
});
const batch = (over: Partial<IngestBatch> = {}): IngestBatch => ({ box_id: 'monash', sessions: [session()], speakers: [], voices: [], captions: [], turns: [], ...over });
const seed = (db: { query: (t: string) => Promise<unknown> }) => db.query(`insert into sources (id, kind, url, tier) values ('yt', 'stream', 'https://example.com/yt', 1)`);
const count = async (db: { query: (t: string) => Promise<{ rows: any[] }> }, table: string) => Number((await db.query(`select count(*) from ${table}`)).rows[0].count);

test('boxAuth compares the bearer token', () => {
  assert.equal(boxAuth('Bearer t', 't'), 'ok');
  assert.equal(boxAuth('Bearer x', 't'), 'denied');
  assert.equal(boxAuth('t', 't'), 'denied');
  assert.equal(boxAuth(null, 't'), 'denied');
  assert.equal(boxAuth('Bearer t', undefined), 'unset');
  assert.equal(boxAuth('Bearer ', ''), 'unset');
});

test('boxAuth treats a whitespace-only token as unset', () => {
  assert.equal(boxAuth('Bearer   ', '   '), 'unset');
  assert.equal(boxAuth('Bearer \n', ' \n\t'), 'unset');
  assert.equal(boxAuth(null, ' '), 'unset');
});

test('parseBatch limits and shapes', () => {
  const many = Array.from({ length: 501 }, (_, i) => turn(i + 1));
  const big = parseBatch({ box_id: 'monash', turns: many });
  assert.ok(!big.ok && big.status === 413);
  const zero = parseBatch({ box_id: 'monash', turns: [turn(0)] });
  assert.ok(!zero.ok && zero.status === 400 && /turns\[0\]\.seq/.test(zero.error));
  const min = parseBatch({ box_id: 'monash' });
  assert.ok(min.ok);
  assert.deepEqual([min.batch.sessions, min.batch.speakers, min.batch.voices, min.batch.turns], [[], [], [], []]);
  const voice = { session_id: SID, speaker_id: 'S1', n: 3, embedding: [0.5, 0.25] };
  assert.ok(parseBatch({ box_id: 'monash', voices: [voice] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', voices: [{ ...voice, n: 0 }] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', voices: [{ ...voice, embedding: [] }] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', voices: [{ ...voice, embedding: [0.5, 'x'] }] }).ok);
  assert.ok(!parseBatch({ box_id: '' }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', turns: [{ ...turn(1), t1: 0 }] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', turns: [{ ...turn(1), text: '' }] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', turns: [turn(1, 'x', 'not-a-uuid')] }).ok);
});

test('a batch lands in the stream tables', async () => {
  await withSchema('box_land', async (db) => {
    await seed(db);
    const b = batch({
      speakers: [speaker({ name: 'Jay Powell', role: 'Chair', name_source: 'transcript', confidence: 0.9, evidence: 'introduced' }), speaker({ speaker_id: 'S2', merged_into: 'S1' })],
      turns: [turn(1), turn(2), turn(3)],
    });
    assert.deepEqual(await applyBatch(db as unknown as Pool, b), { turns: 3 });
    const s = (await db.query(`select status, video_id, asr_model from stream_sessions`)).rows;
    assert.deepEqual(s, [{ status: 'live', video_id: 'v1', asr_model: 'm' }]);
    const sp = (await db.query(`select label, name, role, method, confidence, merged_into from stream_speakers order by label`)).rows;
    assert.deepEqual(sp, [
      { label: 'S1', name: 'Jay Powell', role: 'Chair', method: 'transcript', confidence: 0.9, merged_into: null },
      { label: 'S2', name: null, role: null, method: null, confidence: null, merged_into: 'S1' },
    ]);
    const seg = (await db.query(`select seq, t0, t1, text, speaker from stream_segments order by seq`)).rows;
    assert.deepEqual(seg.map((r) => [Number(r.seq), r.t0, r.t1, r.text, r.speaker]), [[1, 1, 2, 'line 1', 'S1'], [2, 2, 3, 'line 2', 'S1'], [3, 3, 4, 'line 3', 'S1']]);
  });
});

test('the same batch twice changes nothing', async () => {
  await withSchema('box_twice', async (db) => {
    await seed(db);
    const b = batch({ speakers: [speaker({ name: 'A' })], turns: [turn(1), turn(2)] });
    await applyBatch(db as unknown as Pool, b);
    const before = [await count(db, 'stream_segments'), await count(db, 'stream_speakers'), await count(db, 'stream_sessions')];
    assert.deepEqual(await applyBatch(db as unknown as Pool, b), { turns: 0 });
    assert.deepEqual([await count(db, 'stream_segments'), await count(db, 'stream_speakers'), await count(db, 'stream_sessions')], before);
    await applyBatch(db as unknown as Pool, batch({ turns: [turn(1, 'rewritten')] }));
    assert.equal((await db.query(`select text from stream_segments where seq = 1`)).rows[0].text, 'line 1');
  });
});

test('a later speaker state replaces the earlier one, turns untouched', async () => {
  await withSchema('box_replace', async (db) => {
    await seed(db);
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker()], turns: [turn(1), turn(2)] }));
    const segs = async () => (await db.query(`select row_to_json(s) as j from stream_segments s order by seq`)).rows;
    const before = await segs();
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker({ name: 'Jay Powell', name_source: 'caption' })] }));
    const row = (await db.query(`select name, method from stream_speakers`)).rows;
    assert.deepEqual(row, [{ name: 'Jay Powell', method: 'caption' }]);
    assert.deepEqual(await segs(), before);
  });
});

test('a human-set or retracted speaker row is left alone', async () => {
  await withSchema('box_guard', async (db) => {
    await seed(db);
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker({ name: 'A' }), speaker({ speaker_id: 'S2', name: 'B' })] }));
    await db.query(`update stream_speakers set method = 'human' where label = 'S1'`);
    await db.query(`update stream_speakers set retracted_at = now() where label = 'S2'`);
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker({ name: 'X', name_source: 'caption' }), speaker({ speaker_id: 'S2', name: 'Y', name_source: 'caption' })] }));
    const rows = (await db.query(`select label, name, method from stream_speakers order by label`)).rows;
    assert.deepEqual(rows, [{ label: 'S1', name: 'A', method: 'human' }, { label: 'S2', name: 'B', method: null }]);
  });
});

test('a renamed speaker loses its entity link', async () => {
  await withSchema('box_link', async (db) => {
    await seed(db);
    await db.query(`insert into entities (id, type, name) values ('p:powell', 'person', 'Powell')`);
    const push = (name: string) => applyBatch(db as unknown as Pool, batch({ speakers: [speaker({ name })] }));
    await push('Powell');
    await db.query(`update stream_speakers set entity_id = 'p:powell'`);
    await push('Powell');
    assert.equal((await db.query(`select entity_id from stream_speakers`)).rows[0].entity_id, 'p:powell');
    await push('Jerome Powell');
    assert.equal((await db.query(`select entity_id from stream_speakers`)).rows[0].entity_id, null);
  });
});

test('an unknown source rejects the whole batch', async () => {
  await withSchema('box_source', async (db) => {
    await seed(db);
    await db.query(`insert into sources (id, kind, url, tier) values ('feed', 'rss', 'https://example.com/f', 1)`);
    const other = '22222222-2222-4222-8222-222222222222';
    const b = batch({ sessions: [session(), session({ id: other, source_id: 'feed' })], turns: [turn(1)] });
    await assert.rejects(() => applyBatch(db as unknown as Pool, b), (e: Error) => e instanceof BatchRejected && e.message === `session ${other}: unknown source feed`);
    assert.equal(await count(db, 'stream_sessions'), 0);
    assert.equal(await count(db, 'stream_segments'), 0);
  });
});

test('a turn for an unknown session rejects the batch', async () => {
  await withSchema('box_turn', async (db) => {
    await seed(db);
    const other = '33333333-3333-4333-8333-333333333333';
    await assert.rejects(
      () => applyBatch(db as unknown as Pool, batch({ turns: [turn(1), turn(2, 'x', other)] })),
      (e: Error) => e instanceof BatchRejected && e.message === `turn ${other}#2: unknown session`,
    );
    assert.equal(await count(db, 'stream_sessions'), 0);
    assert.equal(await count(db, 'stream_segments'), 0);
  });
});

test('loadPlan orders by priority and reports the switch', async () => {
  await withSchema('box_plan', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier, stream_enabled, speech) values ('b', 'stream', 'ub', 2, false, true), ('a', 'stream', 'ua', 1, true, true), ('c', 'stream', 'uc', 4, true, false), ('r', 'rss', 'ur', 1, true, true)`);
    await db.query(`update sources set stream_priority = 3 where id = 'a'`);
    await db.query(`delete from box_settings`);
    assert.deepEqual(await loadPlan(db), {
      slots: 2,
      // 'c' has the operator's speech switch off, so the box must not run it.
      sources: [{ id: 'b', url: 'ub', priority: 2, enabled: false }, { id: 'a', url: 'ua', priority: 3, enabled: true }, { id: 'c', url: 'uc', priority: 4, enabled: false }],
      videos: [],
    });
    await db.query(`insert into box_settings values ('monash', 1)`);
    assert.equal((await loadPlan(db)).slots, 1);
  });
});

test('the heartbeat replaces the box status', async () => {
  await withSchema('box_beat', async (db) => {
    await seed(db);
    await applyBatch(db as unknown as Pool, batch({ heartbeat: { at: '2026-12-01T10:00:00Z', running: 1 } }));
    await applyBatch(db as unknown as Pool, batch({ heartbeat: { at: '2026-12-01T10:00:15Z', running: 2 } }));
    const rows = (await db.query(`select box_id, at, payload from box_status`)).rows;
    assert.equal(rows.length, 1);
    assert.equal(new Date(rows[0].at).toISOString(), '2026-12-01T10:00:15.000Z');
    assert.deepEqual(rows[0].payload, { at: '2026-12-01T10:00:15Z', running: 2 });
  });
});

test('an ended session never goes back to a running status, and keeps its ended_at and started_at', async () => {
  await withSchema('box_ended', async (db) => {
    await seed(db);
    const apply = (s: ReturnType<typeof session>) => applyBatch(db as unknown as Pool, batch({ sessions: [s] }));
    const row = async () => (await db.query(`select status, error, started_at, ended_at from stream_sessions`)).rows[0];
    await apply(session({ status: 'stopped', started_at: '2026-12-01T10:00:00Z', ended_at: '2026-12-01T11:00:00Z' }));
    // An older batch, sent before the end, lands late.
    await apply(session({ status: 'live', started_at: '2026-12-01T09:59:00Z', ended_at: null }));
    let r = await row();
    assert.equal(r.status, 'stopped');
    assert.equal(new Date(r.started_at).toISOString(), '2026-12-01T10:00:00.000Z');
    assert.equal(new Date(r.ended_at).toISOString(), '2026-12-01T11:00:00.000Z');
    // A later ended batch with another end time does not move it either.
    await apply(session({ status: 'stopped', ended_at: '2026-12-01T11:05:00Z' }));
    r = await row();
    assert.equal(new Date(r.ended_at).toISOString(), '2026-12-01T11:00:00.000Z');
  });
});

test('a session ended in error keeps its status and message against an older live batch', async () => {
  await withSchema('box_ended_error', async (db) => {
    await seed(db);
    const apply = (s: ReturnType<typeof session>) => applyBatch(db as unknown as Pool, batch({ sessions: [s] }));
    await apply(session({ status: 'error', error: 'speech lost', ended_at: '2026-12-01T11:00:00Z' }));
    await apply(session({ status: 'starting', started_at: null, error: null, ended_at: null }));
    const r = (await db.query(`select status, error, started_at, ended_at from stream_sessions`)).rows[0];
    assert.deepEqual([r.status, r.error], ['error', 'speech lost']);
    assert.equal(new Date(r.started_at).toISOString(), '2026-12-01T10:00:00.000Z');
    assert.equal(new Date(r.ended_at).toISOString(), '2026-12-01T11:00:00.000Z');
  });
});

test('a running session still moves on: starting to live to stopped, started_at set once', async () => {
  await withSchema('box_progress', async (db) => {
    await seed(db);
    const apply = (s: ReturnType<typeof session>) => applyBatch(db as unknown as Pool, batch({ sessions: [s] }));
    await apply(session({ status: 'starting', started_at: null }));
    await apply(session({ status: 'live', started_at: '2026-12-01T10:00:00Z' }));
    await apply(session({ status: 'stopped', ended_at: '2026-12-01T11:00:00Z' }));
    const r = (await db.query(`select status, started_at, ended_at from stream_sessions`)).rows[0];
    assert.equal(r.status, 'stopped');
    assert.equal(new Date(r.started_at).toISOString(), '2026-12-01T10:00:00.000Z');
    assert.equal(new Date(r.ended_at).toISOString(), '2026-12-01T11:00:00.000Z');
  });
});

test('a later batch with merged_into or name null clears neither', async () => {
  await withSchema('box_speaker_keep', async (db) => {
    await seed(db);
    await applyBatch(db as unknown as Pool, batch({ speakers: [
      speaker({ name: 'Jay Powell', role: 'Chair', name_source: 'transcript', confidence: 0.9, evidence: 'introduced' }),
      speaker({ speaker_id: 'S2', merged_into: 'S1' }),
    ] }));
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker(), speaker({ speaker_id: 'S2' })] }));
    const rows = (await db.query(`select label, name, role, method, confidence, evidence, merged_into from stream_speakers order by label`)).rows;
    assert.deepEqual(rows, [
      { label: 'S1', name: 'Jay Powell', role: 'Chair', method: 'transcript', confidence: 0.9, evidence: 'introduced', merged_into: null },
      { label: 'S2', name: null, role: null, method: null, confidence: null, evidence: null, merged_into: 'S1' },
    ]);
  });
});

test('boxHealth reads the newest heartbeat and calls a silent box offline', async () => {
  await withSchema('box_health', async (db) => {
    assert.deepEqual(await boxHealth(db), { ok: false, error: 'never heard from it' });
    await db.query(`insert into box_status (box_id, at, payload, received_at) values ('monash', now(), $1, now() - interval '5 s')`,
      [JSON.stringify({ slots_used: 1, max_slots: 5, outbox_depth: 210, version: '20c4305abc' })]);
    assert.deepEqual(await boxHealth(db), { ok: true, boxId: 'monash', ageS: 5, slotsUsed: 1, maxSlots: 5, outboxDepth: 210, version: '20c4305abc', videosBlockedUntil: null });
    await db.query(`update box_status set received_at = now() - interval '90 s'`);
    assert.deepEqual(await boxHealth(db), { ok: false, error: 'last heard 90 s ago' });
  });
});

test('a voiceprint lands in session_voices, takes its newest state, and goes when its speaker is merged away', async () => {
  await withSchema('box_voices', async (db) => {
    await seed(db);
    const voice = (speaker_id: string, n: number, embedding: number[]) => ({ session_id: SID, speaker_id, n, embedding });
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker(), speaker({ speaker_id: 'S2' })], voices: [voice('S1', 3, [1, 0]), voice('S2', 2, [0, 1])] }));
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker(), speaker({ speaker_id: 'S2', merged_into: 'S1' })], voices: [voice('S1', 5, [0.5, 0.5])] }));
    assert.deepEqual((await db.query(`select label, n, embedding from session_voices`)).rows, [{ label: 'S1', n: 5, embedding: [0.5, 0.5] }]);
    await assert.rejects(
      () => applyBatch(db as unknown as Pool, batch({ voices: [{ ...voice('S1', 6, [1, 0]), session_id: '22222222-2222-4222-8222-222222222222' }] })),
      BatchRejected,
    );
  });
});

test('the caption crop that named a speaker is stored once per speaker, replaced by a newer frame, and must be a JPEG', async () => {
  const jpeg = (...rest: number[]) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...rest]).toString('base64');
  const crop = (frame_id: number, jpeg_b64: string) => ({ session_id: SID, speaker_id: 'S1', frame_id, jpeg_b64 });
  assert.ok(parseBatch({ box_id: 'monash', captions: [crop(1, jpeg(1, 2))] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', captions: [crop(1, Buffer.from('not a jpeg').toString('base64'))] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', captions: [crop(0, jpeg(1, 2))] }).ok);
  await withSchema('box_captions', async (db) => {
    await seed(db);
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker()], captions: [crop(7, jpeg(1, 2))] }));
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker()], captions: [crop(9, jpeg(3, 4))] }));
    assert.deepEqual((await db.query(`select label, frame_id::int, encode(image, 'base64') as b64 from speaker_captions`)).rows, [{ label: 'S1', frame_id: 9, b64: jpeg(3, 4) }]);
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker({ merged_into: 'S2' })] }));
    assert.equal(await count(db, 'speaker_captions'), 0);
  });
});

test('knownVoices gives one voiceprint per person, the longest heard, under the canonical name and with their latest role', async () => {
  await withSchema('box_known', async (db) => {
    await seed(db);
    const OTHER = '22222222-2222-4222-8222-222222222222';
    await db.query(`
      insert into stream_sessions (id, source_id, video_id, status) values ('${SID}', 'yt', 'v', 'stopped'), ('${OTHER}', 'yt', 'v', 'stopped');
      insert into entities (id, type, name) values ('p:lisa', 'person', 'Lisa Abramowicz'), ('p:liza', 'person', 'Liza Abramowitz'), ('p:tom', 'person', 'Tom Keene');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('entity', 'p:liza', 'alias_of', 'entity', 'p:lisa');
      insert into voiceprints (person_id, embedding, session, label, n) values
        ('p:lisa', '{1,0}', '${SID}', 'S1', 9), ('p:liza', '{0.5,0.5}', '${OTHER}', 'S1', 40), ('p:tom', '{0,1}', '${SID}', 'S2', 4);
      insert into stream_speakers (session_id, label, name, entity_id, role, method) values ('${SID}', 'S1', 'Lisa Abramowicz', 'p:lisa', 'Co-host, Bloomberg Surveillance', 'caption');
    `);
    assert.deepEqual(await knownVoices(db as unknown as Pool), [{ name: 'Lisa Abramowicz', role: 'Co-host, Bloomberg Surveillance', embedding: [0.5, 0.5], n: 40 }]);
  });
});

test('a voice the box marks as a promo voice keeps its name but not its person or its voiceprint, until the box lifts the mark', async () => {
  await withSchema('box_promo', async (db) => {
    await seed(db);
    const named = speaker({ name: 'Jeny Yeung', name_source: 'caption', confidence: 0.8, evidence: 'JENY YEUNG' });
    await applyBatch(db as unknown as Pool, batch({ speakers: [named], voices: [{ session_id: SID, speaker_id: 'S1', n: 9, embedding: [1, 0] }] }));
    assert.deepEqual(await assignSpeakers(db), { linked: 1, assigned: 0 });
    assert.deepEqual(await storeVoiceprints(db), { stored: 1 });

    await applyBatch(db as unknown as Pool, batch({ speakers: [{ ...named, promo: true }] }));
    assert.deepEqual((await db.query(`select promo, name, method, entity_id, link_confidence from stream_speakers`)).rows,
      [{ promo: true, name: 'Jeny Yeung', method: 'caption', entity_id: null, link_confidence: null }]);
    assert.deepEqual(await assignSpeakers(db), { linked: 0, assigned: 0 });
    assert.deepEqual(await matchVoices(db), { matched: 0 });
    await storeVoiceprints(db);
    assert.deepEqual(await knownVoices(db as unknown as Pool), []);

    await applyBatch(db as unknown as Pool, batch({ speakers: [named] }));
    assert.deepEqual(await assignSpeakers(db), { linked: 1, assigned: 0 });
    assert.deepEqual(await storeVoiceprints(db), { stored: 1 });
  });
});

// Video runs: links an operator queued, run by the box as sessions of kind 'video'.
const VID = 'abc123DEF_-';
const media = { title: 'Fed chair interview', channel: 'Bloomberg Television', channel_id: 'UCx', description: '00:10 - Jay Powell, Fed', published_at: '2026-11-20T15:00:00Z', duration_s: 1800 };
const vsession = (over: Record<string, unknown> = {}) => session({ source_id: 'youtube-links', video_id: VID, kind: 'video', media, ...over } as any);
const queue = (db: { query: (t: string) => Promise<unknown> }, extra = '') => db.query(
  `insert into videos (video_id, source_id, title, origin, requested_at${extra ? ', status, attempts' : ''}) values ('${VID}', 'youtube-links', 'https://www.youtube.com/watch?v=${VID}', 'link', '2026-12-02T00:00:00Z'${extra})`);
const video = async (db: { query: (t: string) => Promise<{ rows: any[] }> }) => (await db.query(`select * from videos where video_id = '${VID}'`)).rows[0];

test('loadPlan offers waiting link runs, oldest request first', async () => {
  await withSchema('box_plan_videos', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('chan', 'rss', 'https://example.com/c', 2)`);
    await db.query(`insert into videos (video_id, source_id, title, status, attempts, origin, images, requested_at) values
      ('second', 'youtube-links', 'B', 'pending', 0, 'link', true, '2026-12-02T00:00:00Z'),
      ('first', 'chan', 'A', 'error', 2, 'link', false, '2026-12-01T00:00:00Z'),
      ('spent', 'youtube-links', 'S', 'error', 3, 'link', false, '2026-11-01T00:00:00Z'),
      ('gone', 'youtube-links', 'G', 'cancelled', 0, 'link', false, '2026-11-01T00:00:00Z'),
      ('done', 'youtube-links', 'D', 'fetched', 0, 'link', false, '2026-11-01T00:00:00Z')`);
    assert.deepEqual((await loadPlan(db)).videos, [
      { video_id: 'first', source_id: 'chan', url: 'https://www.youtube.com/watch?v=first', images: false, requested_at: '2026-12-01T00:00:00.000Z' },
      { video_id: 'second', source_id: 'youtube-links', url: 'https://www.youtube.com/watch?v=second', images: true, requested_at: '2026-12-02T00:00:00.000Z' },
    ]);
  });
});

test('parseBatch reads a video session and refuses an unknown kind', () => {
  const ok = parseBatch({ box_id: 'monash', sessions: [vsession({ complete: true, error_kind: null })] });
  assert.ok(ok.ok);
  assert.deepEqual([ok.batch.sessions[0].kind, ok.batch.sessions[0].complete, ok.batch.sessions[0].media?.title], ['video', true, 'Fed chair interview']);
  const old = parseBatch({ box_id: 'monash', sessions: [session()] });
  assert.ok(old.ok);
  assert.deepEqual([old.batch.sessions[0].kind, old.batch.sessions[0].complete, old.batch.sessions[0].media], ['live', false, null]);
  const bad = parseBatch({ box_id: 'monash', sessions: [vsession({ kind: 'film' })] });
  assert.ok(!bad.ok && bad.status === 400 && /sessions\[0\]\.kind/.test(bad.error));
  assert.ok(!parseBatch({ box_id: 'monash', sessions: [vsession({ error_kind: 'odd' })] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', sessions: [vsession({ media: { ...media, published_at: 'soon' } })] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', sessions: [vsession({ media: 'x' })] }).ok);
  assert.ok(parseBatch({ box_id: 'monash', speakers: [speaker({ name: 'A B', name_source: 'description' as any })] }).ok);
});

test('a video session must belong to a queued video, and takes the upload time as its clock', async () => {
  await withSchema('box_video_live', async (db) => {
    await assert.rejects(() => applyBatch(db as unknown as Pool, batch({ sessions: [vsession()] })), BatchRejected);
    await queue(db);
    await assert.rejects(() => applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ video_id: 'other000000' })] })), BatchRejected);
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession()] }));
    const s = (await db.query('select kind, status, started_at from stream_sessions')).rows[0];
    assert.deepEqual([s.kind, s.status, s.started_at.toISOString()], ['video', 'live', '2026-11-20T15:00:00.000Z']);
    assert.equal((await video(db)).status, 'pending');
  });
});

test('a video session first pushed before the box looked the video up still takes the upload time as its clock', async () => {
  await withSchema('box_video_late_media', async (db) => {
    await queue(db);
    // The pusher sends a session from the moment it is made: the first batch has no media yet.
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ status: 'starting', media: null })] }));
    assert.equal((await db.query('select started_at from stream_sessions')).rows[0].started_at.toISOString(), '2026-12-02T00:00:00.000Z');
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession()] }));
    assert.equal((await db.query('select started_at from stream_sessions')).rows[0].started_at.toISOString(), '2026-11-20T15:00:00.000Z');
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ status: 'stopped', ended_at: '2026-12-02T00:20:00Z', complete: true })], turns: [turn(1)] }));
    assert.equal((await db.query('select started_at from stream_sessions')).rows[0].started_at.toISOString(), '2026-11-20T15:00:00.000Z');
    // A later batch without media does not move the clock back.
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ status: 'stopped', complete: true, media: null })] }));
    assert.equal((await db.query('select started_at from stream_sessions')).rows[0].started_at.toISOString(), '2026-11-20T15:00:00.000Z');
  });
});

test('a video with no upload time is clocked from when it was requested', async () => {
  await withSchema('box_video_nodate', async (db) => {
    await queue(db);
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ media: { ...media, published_at: null } })] }));
    assert.equal((await db.query('select started_at from stream_sessions')).rows[0].started_at.toISOString(), '2026-12-02T00:00:00.000Z');
  });
});

test('a complete video run is fetched: its turns are stored for episodes, and the video takes what the box learned', async () => {
  await withSchema('box_video_done', async (db) => {
    await queue(db);
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession()] }));
    const done = batch({ sessions: [vsession({ status: 'stopped', ended_at: '2026-12-02T00:20:00Z', complete: true })], turns: [turn(1), turn(2)],
      speakers: [speaker({ name: 'Jay Powell', role: 'Fed', name_source: 'description' as any, confidence: 0.8, evidence: '00:10 - Jay Powell, Fed' })] });
    await applyBatch(db as unknown as Pool, done);
    const v = await video(db);
    assert.deepEqual([v.status, v.session_id, v.title, v.channel, v.description, v.duration_s, v.published_at.toISOString(), v.attempts],
      ['fetched', SID, 'Fed chair interview', 'Bloomberg Television', '00:10 - Jay Powell, Fed', 1800, '2026-11-20T15:00:00.000Z', 0]);
    assert.deepEqual((await db.query('select windowed from stream_segments order by seq')).rows.map((r: any) => r.windowed), [true, true]);
    assert.equal((await db.query('select method from stream_speakers')).rows[0].method, 'description');
    await applyBatch(db as unknown as Pool, done);
    assert.deepEqual([(await video(db)).status, await count(db, 'stream_segments')], ['fetched', 2]);
  });
});

test('a failed video run counts one attempt, once; a stopped or refused one counts none', async () => {
  await withSchema('box_video_fail', async (db) => {
    await queue(db);
    const end = (id: string, over: Record<string, unknown>) => batch({ sessions: [vsession({ id, status: 'error', error: 'boom', ended_at: '2026-12-02T00:20:00Z', ...over })] });
    const id = (n: number) => SID.slice(0, -1) + n;
    await applyBatch(db as unknown as Pool, end(id(1), { error_kind: 'failed' }));
    await applyBatch(db as unknown as Pool, end(id(1), { error_kind: 'failed' }));
    let v = await video(db);
    assert.deepEqual([v.status, v.attempts, v.error, v.session_id], ['error', 1, 'boom', null]);
    await applyBatch(db as unknown as Pool, end(id(2), { error_kind: 'stopped', error: 'stopped by the plan' }));
    await applyBatch(db as unknown as Pool, end(id(3), { error_kind: 'blocked', error: 'Sign in to confirm' }));
    v = await video(db);
    assert.deepEqual([v.status, v.attempts], ['error', 1]);
    // A clean stop that never finished its speaker pass is a failed attempt, not a transcript.
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ id: id(4), status: 'stopped', ended_at: '2026-12-02T00:20:00Z' })], turns: [] }));
    v = await video(db);
    assert.deepEqual([v.status, v.attempts, v.session_id], ['error', 2, null]);
  });
});

test('a first-try stop or refusal leaves the video waiting, and a cancelled video stays cancelled', async () => {
  await withSchema('box_video_stop', async (db) => {
    await queue(db);
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ status: 'error', error: 'stopped by the plan', error_kind: 'stopped', ended_at: '2026-12-02T00:20:00Z' })] }));
    assert.deepEqual([(await video(db)).status, (await video(db)).attempts], ['pending', 0]);
    await db.query(`update videos set status = 'cancelled'`);
    const other = SID.slice(0, -1) + '5';
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ id: other, status: 'stopped', complete: true, ended_at: '2026-12-02T00:20:00Z' })], turns: [turn(1, 'x', other)] }));
    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ id: SID.slice(0, -1) + '6', status: 'error', error: 'boom', error_kind: 'failed' })] }));
    const v = await video(db);
    assert.deepEqual([v.status, v.attempts, v.session_id], ['cancelled', 0, null]);
  });
});

// A video's thumbnail: the box reads the speakers' cards on it, Fiber keeps the picture and copies each card onto its person.
const thumbJpeg = () => sharp({ create: { width: 1280, height: 720, channels: 3, background: { r: 20, g: 20, b: 20 } } }).jpeg().toBuffer();
const CARD_PEOPLE = [
  { name: 'Ross Kempsell', role: 'Member of the House of Lords', handle: '@rosskempsell', moderator: false, photo: { x0: 0.02, y0: 0.6, x1: 0.13, y1: 0.79 }, card: { x0: 0.02, y0: 0.6, x1: 0.2, y1: 0.92 } },
  { name: 'Gareth Jenkinson', role: 'Head of Multimedia, The Block', handle: null, moderator: true, photo: null, card: null },
];

test('parseBatch reads a thumbnail and refuses a bad one', async () => {
  const jpeg_b64 = (await thumbJpeg()).toString('base64');
  const ok = parseBatch({ box_id: 'monash', sessions: [vsession({ thumbnail: { jpeg_b64, people: CARD_PEOPLE } })] });
  assert.ok(ok.ok);
  assert.deepEqual(ok.batch.sessions[0].thumbnail?.people, CARD_PEOPLE);
  const none = parseBatch({ box_id: 'monash', sessions: [vsession()] });
  assert.ok(none.ok && none.batch.sessions[0].thumbnail === null);
  const bad = (thumbnail: unknown) => parseBatch({ box_id: 'monash', sessions: [vsession({ thumbnail })] });
  assert.ok(!bad({ jpeg_b64: 'iVBORw0KGgo=', people: [] }).ok);
  assert.ok(!bad({ jpeg_b64, people: [{ ...CARD_PEOPLE[0], photo: { x0: 0.5, y0: 0, x1: 0.4, y1: 1 } }] }).ok);
  assert.ok(!bad({ jpeg_b64, people: [{ ...CARD_PEOPLE[0], name: '' }] }).ok);
  assert.ok(!parseBatch({ box_id: 'monash', speakers: [speaker({ name_source: 'poster' as any })] }).ok);
  assert.ok(parseBatch({ box_id: 'monash', speakers: [speaker({ name_source: 'thumbnail' as any })] }).ok);
});

test('cropBox pads a box and keeps it on the picture; cardFor matches a name through its honorific', async () => {
  const img = await thumbJpeg();
  const face = await cropBox(img, { x0: 0.02, y0: 0.6, x1: 0.13, y1: 0.79 }, 0.08, 400);
  assert.ok(face && face.bytes[0] === 0xff && face.bytes[1] === 0xd8);
  // 0.11 x 0.19 of 1280x720 is about 141 x 137; padded and cut at the left edge, under the 400 px cap.
  assert.ok(face!.width > 140 && face!.width < 170 && face!.height > 136 && face!.height < 165, `${face!.width}x${face!.height}`);
  assert.equal(await cropBox(img, { x0: 0.5, y0: 0.5, x1: 0.505, y1: 0.505 }, 0, 400), null);
  assert.equal(cardFor('Lord Ross Kempsell', CARD_PEOPLE)?.name, 'Ross Kempsell');
  assert.equal(cardFor('Boris Johnson', CARD_PEOPLE), null);
});

test('a thumbnail-named speaker becomes a person with the card role, the card photo and the card crop as proof', async () => {
  await withSchema('box_thumbnail', async (db) => {
    await queue(db);
    const img = await thumbJpeg();
    await applyBatch(db as unknown as Pool, batch({
      sessions: [vsession({ status: 'stopped', ended_at: '2026-12-02T00:20:00Z', complete: true, thumbnail: { jpeg_b64: img.toString('base64'), people: CARD_PEOPLE } })],
      speakers: [
        speaker({ name: 'Ross Kempsell', role: 'Member of the House of Lords', name_source: 'thumbnail' as any, confidence: 0.85, evidence: 'Lord Ross Kempsell, over to you' }),
        speaker({ speaker_id: 'S2', name: 'Gareth Jenkinson', role: 'Head of Multimedia, The Block', name_source: 'thumbnail' as any, confidence: 0.8, evidence: 'welcome to the debate' }),
      ],
      turns: [turn(1)],
    }));
    const stored = (await db.query('select octet_length(image) as n, people from video_thumbnails')).rows[0];
    assert.deepEqual([stored.n, stored.people], [img.length, CARD_PEOPLE]);
    // Gareth is already a registry person pinned to his Wikidata item, with a reference profile and photo that a card never replaces.
    await db.query(`insert into entities (id, type, name, meta) values ('p:gareth-jenkinson', 'person', 'Gareth Jenkinson', '{"wikidata":"Q1"}')`);
    await db.query(`insert into entity_profiles (entity_id, source, headline, image_url) values ('p:gareth-jenkinson', 'wikipedia', 'British journalist', 'https://example.com/g.jpg')`);
    await assignSpeakers(db);
    assert.deepEqual(await adoptCards(db), { speakers: 2, roles: 1, photos: 1, crops: 1 });
    const ross = (await db.query(`select p.source, p.headline, p.image_url, ei.image_url as shown from entity_profiles p join entity_images ei on ei.entity_id = p.entity_id where p.entity_id = 'p:ross-kempsell'`)).rows[0];
    assert.equal(ross.source, 'card');
    assert.equal(ross.headline, 'Member of the House of Lords');
    assert.match(ross.image_url, /^\/api\/profile-images\/p-ross-kempsell-[0-9a-f]{8}\.jpg$/);
    assert.equal(ross.shown, ross.image_url);
    assert.equal(await count(db, 'photos'), 1);
    const gareth = (await db.query(`select source, headline, image_url from entity_profiles where entity_id = 'p:gareth-jenkinson'`)).rows[0];
    assert.deepEqual(gareth, { source: 'wikipedia', headline: 'British journalist', image_url: 'https://example.com/g.jpg' });
    // Ross's card is his proof; Gareth's card has no box, so no crop.
    assert.deepEqual((await db.query('select label, frame_id from speaker_captions')).rows, [{ label: 'S1', frame_id: '1' }]);
    // Nothing changed since: nothing to copy again.
    assert.deepEqual(await adoptCards(db), { speakers: 0, roles: 0, photos: 0, crops: 0 });
  });
});

test('a card photo is shown before the avatar agent\'s, and neither enrichment nor the avatar agent touch a card person again', async () => {
  await withSchema('box_card_over_wiki', async (db) => {
    await queue(db);
    const img = await thumbJpeg();
    await applyBatch(db as unknown as Pool, batch({
      sessions: [vsession({ status: 'stopped', ended_at: '2026-12-02T00:20:00Z', complete: true, thumbnail: { jpeg_b64: img.toString('base64'), people: CARD_PEOPLE } })],
      speakers: [speaker({ name: 'Ross Kempsell', role: 'Member of the House of Lords', name_source: 'thumbnail' as any, confidence: 0.85, evidence: 'Lord Ross Kempsell, over to you' })],
      turns: [turn(1)],
    }));
    // The avatar agent found another face before the card came.
    await db.query(`insert into entities (id, type, name) values ('p:ross-kempsell', 'person', 'Ross Kempsell')`);
    await db.query(`insert into llm_calls (id, step, prompt_version, model, input) values (90, 'avatar', 'v1', 'test', '')`);
    await db.query(`insert into entity_avatars (entity_id, status, image_url, sha256, call_id) values ('p:ross-kempsell', 'found', '/api/profile-images/other.jpg', 'x', 90)`);
    await assignSpeakers(db);
    await adoptCards(db);
    const p = (await db.query(`select p.source, p.headline, p.summary, p.url, p.roles, p.image_url, ei.image_url as shown, ei.image_source
      from entity_profiles p join entity_images ei on ei.entity_id = p.entity_id where p.entity_id = 'p:ross-kempsell'`)).rows[0];
    assert.deepEqual([p.source, p.headline, p.summary, p.url, p.roles], ['card', 'Member of the House of Lords', null, null, []]);
    assert.match(p.image_url, /^\/api\/profile-images\/p-ross-kempsell-[0-9a-f]{8}\.jpg$/);
    assert.deepEqual([p.shown, p.image_source], [p.image_url, 'card']);
    // Enrichment skips a card person, even forced, and the avatar agent does not look for one.
    const e = await enrich(db, { ids: ['p:ross-kempsell'], force: true, run: async () => { throw new Error('no model call expected'); } });
    assert.equal(e.targets, 0);
    assert.ok(!(await pendingAvatars(db, { force: true })).includes('p:ross-kempsell'));
  });
});

test('a caption role replaces a role heard in a broadcast, and a lookup that misses keeps the card', async () => {
  await withSchema('box_card_role', async (db) => {
    await seed(db);
    await applyBatch(db as unknown as Pool, batch({ speakers: [speaker({ name: 'Cameron Dawson', role: 'New Edge Wealth Chief Investment Officer', name_source: 'caption', confidence: 0.9, evidence: 'CAMERON DAWSON' })] }));
    await db.query(`insert into entities (id, type, name) values ('p:cameron-dawson', 'person', 'Cameron Dawson')`);
    await db.query(`insert into entity_profiles (entity_id, source, headline, roles) values ('p:cameron-dawson', 'stream', 'guest, New Edge Wealth', '[{"title":"guest","org":"New Edge Wealth"}]')`);
    await assignSpeakers(db);
    assert.equal((await adoptCards(db)).roles, 1);
    const p = (await db.query(`select source, headline, roles from entity_profiles where entity_id = 'p:cameron-dawson'`)).rows[0];
    assert.deepEqual(p, { source: 'stream', headline: 'New Edge Wealth Chief Investment Officer', roles: [] });
  });
});

test('a fetched video run again replaces its session, retracts the old run\'s claims, and the old session is never argued', async () => {
  await withSchema('box_rerun', async (db) => {
    await queue(db);
    const NEW = SID.slice(0, -1) + '9';
    const finish = (id: string) => batch({ sessions: [vsession({ id, status: 'stopped', ended_at: '2026-12-02T00:20:00Z', complete: true })], turns: [turn(1, 'line', id)] });
    await applyBatch(db as unknown as Pool, finish(SID));
    assert.equal((await video(db)).session_id, SID);
    // What the pipeline made of the first run: an episode, an arguments call on one window, a live claim, and a window
    // of conversation that was never argued.
    await db.query(`insert into episodes (id, source_id, kind, url, title, stream_session_id) values (7, 'youtube-links', 'stream', 'u', 'v', '${SID}')`);
    await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (70, 'arguments', 'video-v1', 'test', '', 'window', '7:0')`);
    await db.query(`insert into claims (id, statement, certainty, first_said_at, call_id) values (700, 'old claim', 'likely', '2026-12-02T00:00:00Z', 70)`);
    await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (71, 'noise', 'v1', 'test', '', 'span', '1')`);
    await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, t0, said_at, voice_label, noise, noise_call_id) values (1, 7, 0, 'line', 0, 4, 200, '2026-12-02T00:03:20Z', 'S1', 'conversation', 71)`);

    assert.deepEqual(await addLink(db, 'https://www.youtube.com/watch?v=' + VID), { videoId: VID, result: 'already_fetched' });
    assert.deepEqual(await addLink(db, 'https://www.youtube.com/watch?v=' + VID, { rerun: true }), { videoId: VID, result: 'rerun' });
    let v = await video(db);
    // Waiting again, with the old run still its session until the new one is fetched.
    assert.deepEqual([v.status, v.session_id, v.attempts], ['pending', SID, 0]);
    assert.equal((await db.query('select status from claims where id = 700')).rows[0].status, 'live');

    await applyBatch(db as unknown as Pool, batch({ sessions: [vsession({ id: NEW })] }));
    await applyBatch(db as unknown as Pool, finish(NEW));
    v = await video(db);
    assert.deepEqual([v.status, v.session_id], ['fetched', NEW]);
    assert.equal((await db.query('select status from claims where id = 700')).rows[0].status, 'retracted');
    // The old session's window is neither a video window nor a live one any more.
    assert.deepEqual([(await pendingWindows(db, null, 'live')).length, (await pendingWindows(db, null, 'video')).map((w) => w.windowId)], [0, []]);
  });
});


test('parseBatch reads the cards a video showed and refuses a bad one', async () => {
  const jpeg_b64 = (await thumbJpeg()).toString('base64');
  const ok = parseBatch({ box_id: 'monash', sessions: [vsession({ cards: [{ t: 2.5, jpeg_b64, people: CARD_PEOPLE }] })] });
  assert.ok(ok.ok);
  assert.deepEqual(ok.batch.sessions[0].cards, [{ t: 2.5, jpeg_b64, people: CARD_PEOPLE }]);
  const none = parseBatch({ box_id: 'monash', sessions: [vsession()] });
  assert.ok(none.ok && none.batch.sessions[0].cards.length === 0);
  const bad = (cards: unknown) => parseBatch({ box_id: 'monash', sessions: [vsession({ cards })] });
  assert.ok(!bad({ t: 0, jpeg_b64, people: [] }).ok);
  assert.ok(!bad([{ t: -1, jpeg_b64, people: [] }]).ok);
  assert.ok(!bad([{ t: 0, jpeg_b64: 'iVBORw0KGgo=', people: [] }]).ok);
  assert.ok(!bad([{ t: 0, jpeg_b64, people: [{ ...CARD_PEOPLE[0], name: '' }] }]).ok);
  assert.ok(!bad(Array.from({ length: 13 }, (_, t) => ({ t, jpeg_b64, people: [] }))).ok);
});

test('a speaker named from a card the video showed takes the photo and the crop from that card', async () => {
  await withSchema('box_video_card', async (db) => {
    await queue(db);
    const img = await thumbJpeg();
    const ray = { name: 'Ray Dalio', role: 'Founder & Mentor, Bridgewater Associates', handle: null, moderator: false, photo: { x0: 0.43, y0: 0.48, x1: 0.55, y1: 0.76 }, card: { x0: 0.42, y0: 0.47, x1: 0.56, y1: 0.92 } };
    const send = () => applyBatch(db as unknown as Pool, batch({
      sessions: [vsession({ status: 'stopped', ended_at: '2026-12-02T00:20:00Z', complete: true, cards: [{ t: 0, jpeg_b64: img.toString('base64'), people: [ray] }] })],
      speakers: [speaker({ name: 'Ray Dalio', role: 'Founder & Mentor, Bridgewater Associates', name_source: 'thumbnail' as any, confidence: 0.75, evidence: 'The card at 0:00 prints Ray Dalio, and S1 holds 100% of the first 60 s of talk after it.' })],
      turns: [turn(1)],
    }));
    await send();
    // The same cards sent again replace, not duplicate.
    await send();
    const stored = (await db.query('select t, octet_length(image) as n, people from video_cards')).rows;
    assert.deepEqual(stored, [{ t: 0, n: img.length, people: [ray] }]);
    assert.equal((await db.query('select count(*)::int as n from video_thumbnails')).rows[0].n, 0);
    await assignSpeakers(db);
    assert.deepEqual(await adoptCards(db), { speakers: 1, roles: 1, photos: 1, crops: 1 });
    const p = (await db.query(`select source, headline, image_url from entity_profiles where entity_id = 'p:ray-dalio'`)).rows[0];
    assert.deepEqual([p.source, p.headline], ['card', 'Founder & Mentor, Bridgewater Associates']);
    assert.match(p.image_url, /^\/api\/profile-images\/p-ray-dalio-[0-9a-f]{8}\.jpg$/);
    assert.deepEqual((await db.query('select label from speaker_captions')).rows, [{ label: 'S1' }]);
  });
});
