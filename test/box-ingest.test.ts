import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyBatch, BatchRejected, boxAuth, boxHealth, knownVoices, loadPlan, parseBatch, type IngestBatch } from '../web/lib/box.ts';
import { assignSpeakers } from '../src/pipeline/speaker.ts';
import { matchVoices, storeVoiceprints } from '../src/pipeline/voiceprints.ts';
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
    assert.deepEqual(await boxHealth(db), { ok: true, boxId: 'monash', ageS: 5, slotsUsed: 1, maxSlots: 5, outboxDepth: 210, version: '20c4305abc' });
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
