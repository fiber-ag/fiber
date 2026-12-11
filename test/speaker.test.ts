import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClaudeMeta, ClaudeRequest, RunClaude } from '../src/llm.ts';
import { assignSpeakers, nameStreamSpeakers, speakerEntity } from '../src/pipeline/speaker.ts';
import { withSchema } from './schema.ts';

const meta = (error: string | null = null): ClaudeMeta => ({ model: 'test', duration_ms: 1, usage: null, cost_usd: 0.01, error });

test('speakerEntity links registry people by full name, reuses one entity per full name, and skips first names', () => withSchema('speaker_entity_test', async (db) => {
  await db.query(`
    insert into entities (id, type, name) values ('p:jerome-powell', 'person', 'Jerome Powell'), ('p:donald-trump', 'person', 'Donald Trump');
    insert into entity_aliases (entity_id, alias, mode) values ('p:donald-trump', 'Trump', 'word_ci');
  `);
  assert.deepEqual(await speakerEntity(db, 'jerome powell', 'sA', 'I am Jerome Powell'), { id: 'p:jerome-powell', confidence: 0.9 });
  assert.deepEqual(await speakerEntity(db, 'Moritz Kramer', 'sA', "LBBW's chief economist, Moritz Kramer"), { id: 'p:moritz-kramer', confidence: 0.7 });
  assert.deepEqual(await speakerEntity(db, 'Moritz Kramer', 'sB', 'Moritz Kramer joins us'), { id: 'p:moritz-kramer', confidence: 0.7 });
  assert.deepEqual(await speakerEntity(db, 'Lara Trump', 'sA', "I'm Lara Trump"), { id: 'p:lara-trump', confidence: 0.7 }, 'a shared surname is not the registry person');
  const made = (await db.query(`select name, type, meta from entities where id = 'p:moritz-kramer'`)).rows;
  assert.deepEqual(made, [{ name: 'Moritz Kramer', type: 'person', meta: { origin: 'speaker', session: 'sA', evidence: "LBBW's chief economist, Moritz Kramer" } }]);
  assert.equal((await db.query(`select count(*)::int n from entity_aliases where entity_id = 'p:moritz-kramer'`)).rows[0].n, 0, 'no alias, so triage never matches it');
  assert.equal(await speakerEntity(db, 'Olivia', 'sA', 'Olivia, thanks'), null);
  assert.equal(await speakerEntity(db, 'Dr. Olivia', 'sA', 'Dr. Olivia, thanks'), null, 'a title is not a first name');
}));

test('speakerEntity strips titles and follows alias_of', () => withSchema('speaker_entity_alias_test', async (db) => {
  await db.query(`
    insert into entities (id, type, name) values ('p:lisa-cook', 'person', 'Lisa Cook'), ('p:parmy-olson', 'person', 'Parmy Olson');
    insert into entities (id, type, name, meta) values ('p:parmi-olson', 'person', 'Parmi Olson', '{"origin":"speaker"}');
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('entity', 'p:parmi-olson', 'alias_of', 'entity', 'p:parmy-olson');
  `);
  assert.deepEqual(await speakerEntity(db, 'Dr. Lisa Cook', 'sA', 'Dr. Lisa Cook joins us'), { id: 'p:lisa-cook', confidence: 0.9 });
  assert.deepEqual(await speakerEntity(db, 'Governor Lisa Cook', 'sA', 'Governor Lisa Cook'), { id: 'p:lisa-cook', confidence: 0.9 });
  assert.deepEqual(await speakerEntity(db, 'Parmi Olson', 'sB', 'Parmi Olson, thanks'), { id: 'p:parmy-olson', confidence: 0.7 });
  assert.equal((await db.query(`select count(*)::int n from entities`)).rows[0].n, 3, 'no new entity');
}));

test('nameStreamSpeakers names voices through runAgent, drops unevidenced names, and assignSpeakers sets person_id on conversation spans', () => withSchema('speaker_test', async (db) => {
  const session = '00000000-0000-0000-0000-00000000000a';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, started_at, status) values ('${session}', 'bb', 'v', '2026-12-01T10:00:00Z', 'live');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${session}', 1, 0, 2, 'I''m Guy Johnson.', 'S1'),
      ('${session}', 2, 3, 6, 'Joining us is Moritz Kramer, chief economist at LBBW.', 'S2'),
      ('${session}', 3, 7, 9, 'Rates will fall.', 'S3'),
      ('${session}', 4, 10, 12, 'Subscribers can watch it on the hub.', 'S1');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', '${session}');
    insert into spans (episode_id, ord, text, char_start, char_end, said_at, voice_label, noise) values
      (1, 0, 'I''m Guy Johnson.', 0, 1, now(), 'S1', 'conversation'),
      (1, 1, 'Joining us is Moritz Kramer, chief economist at LBBW.', 0, 1, now(), 'S2', 'conversation'),
      (1, 2, 'Rates will fall.', 0, 1, now(), 'S3', 'conversation'),
      (1, 3, 'Subscribers can watch it on the hub.', 0, 1, now(), 'S1', 'promo');
  `);
  const requests: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    requests.push(req);
    return {
      output: { speakers: [
        { label: 'S1', name: 'Guy Johnson', role: null, evidence: "I'm Guy Johnson." },
        { label: 'S3', name: 'Moritz Kramer', role: 'chief economist at LBBW', evidence: 'made up' },
      ] },
      meta: meta(),
    };
  };
  const r = await nameStreamSpeakers(db, { run });
  assert.deepEqual([r.calls, r.named, r.errors], [1, 1, 0]);
  assert.deepEqual((requests[0].schema as any).properties.speakers.items.properties.label.enum, ['S1', 'S2', 'S3']);
  assert.deepEqual((await db.query(`select step, subject_kind, subject_id, prompt_version, dropped from llm_calls`)).rows,
    [{ step: 'speaker', subject_kind: 'episode', subject_id: '1', prompt_version: 'v2', dropped: ['label S3: evidence does not name Moritz Kramer in the transcript'] }]);
  assert.equal((await nameStreamSpeakers(db, { run })).calls, 0, 'no new segments, no call');

  assert.deepEqual(await assignSpeakers(db), { linked: 1, assigned: 1 });
  assert.deepEqual((await db.query(`select voice_label, person_id, person_confidence, person_evidence, person_call_id is not null as traced from spans where person_id is not null`)).rows,
    [{ voice_label: 'S1', person_id: 'p:guy-johnson', person_confidence: 0.7, person_evidence: "I'm Guy Johnson.", traced: true }]);
  assert.deepEqual(await assignSpeakers(db), { linked: 0, assigned: 0 });

  await db.query(`update stream_speakers set name = 'Tom Mackenzie', entity_id = null where label = 'S1'`);
  assert.deepEqual(await assignSpeakers(db), { linked: 1, assigned: 1 }, 'a renamed voice moves its turns to the new person');
  assert.deepEqual((await db.query(`select person_id from spans where voice_label = 'S1' and noise = 'conversation'`)).rows, [{ person_id: 'p:tom-mackenzie' }]);

  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ('${session}', 5, 13, 15, 'Thanks Anna Edwards.', 'S2')`);
  const failing: RunClaude = async () => ({ output: null, meta: meta('rate limited') });
  assert.deepEqual([(await nameStreamSpeakers(db, { run: failing })).errors, (await nameStreamSpeakers(db, { run: failing })).calls], [1, 0], 'a failed call still advances the cursor');
}));

test('a weak voice is sent once with its candidates, and the agent can confirm one', () => withSchema('speaker_weak_test', async (db) => {
  const session = '00000000-0000-0000-0000-00000000000a';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, started_at, status) values ('${session}', 'bb', 'v', '2026-12-01T10:00:00Z', 'live');
    insert into entities (id, type, name) values ('p:guy-johnson', 'person', 'Guy Johnson'), ('p:lisa-mateo', 'person', 'Lisa Mateo');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${session}', 1, 0, 2, 'Over to you in London.', 'S3'),
      ('${session}', 2, 3, 6, 'Thanks, markets are quiet.', 'S1');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', '${session}');
    insert into session_voices (session_id, label, embedding, n, candidates) values
      ('${session}', 'S3', '{1,0}', 5, '[{"person_id":"p:guy-johnson","name":"Guy Johnson","similarity":0.62}]');
    insert into stream_speakers (session_id, label, name, entity_id, evidence, method, confidence) values
      ('${session}', 'S1', 'Lisa Mateo', 'p:lisa-mateo', 'corrected by hand', 'human', 1);
  `);
  const requests: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    requests.push(req);
    return { output: { speakers: [
      { label: 'S3', name: 'Guy Johnson', role: null, evidence: 'Over to you in London.' },
      { label: 'S1', name: 'Anna Edwards', role: null, evidence: 'Thanks, markets are quiet.' },
    ] }, meta: meta() };
  };
  const r = await nameStreamSpeakers(db, { run });
  assert.deepEqual([r.calls, r.named], [1, 1]);
  assert.match(requests[0].user, /Voiceprint candidates \(similarity from code\):\n- S3: Guy Johnson 0\.62/);
  assert.deepEqual((await db.query(`select label, name, entity_id, confidence, method from stream_speakers order by label`)).rows, [
    { label: 'S1', name: 'Lisa Mateo', entity_id: 'p:lisa-mateo', confidence: 1, method: 'human' },
    { label: 'S3', name: 'Guy Johnson', entity_id: 'p:guy-johnson', confidence: 0.62, method: 'agent+voiceprint' },
  ]);
  assert.deepEqual((await db.query(`select dropped from llm_calls`)).rows, [{ dropped: ['label S1: set by a person'] }]);
  assert.equal((await db.query(`select count(*)::int n from session_voices where asked_call_id is not null`)).rows[0].n, 1);

  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ('${session}', 3, 7, 9, 'Quiet indeed.', 'S3')`);
  assert.equal((await nameStreamSpeakers(db, { run })).calls, 0, 'a voice already asked about is not asked again');
}));

test('voiceprint candidates need real evidence, and a linked voice gets none', () => withSchema('speaker_weak_evidence_test', async (db) => {
  const session = '00000000-0000-0000-0000-00000000000a';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, started_at, status) values ('${session}', 'bb', 'v', '2026-12-01T10:00:00Z', 'live');
    insert into entities (id, type, name) values ('p:guy-johnson', 'person', 'Guy Johnson'), ('p:lisa-mateo', 'person', 'Lisa Mateo');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${session}', 1, 0, 2, 'Over to you in London.', 'S3'), ('${session}', 2, 3, 6, 'Markets are quiet today.', 'S1');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', '${session}');
    insert into session_voices (session_id, label, embedding, n, candidates) values
      ('${session}', 'S3', '{1,0}', 5, '[{"person_id":"p:guy-johnson","name":"Guy Johnson","similarity":0.62}]'),
      ('${session}', 'S1', '{0,1}', 5, '[{"person_id":"p:guy-johnson","name":"Guy Johnson","similarity":0.6}]');
    insert into stream_speakers (session_id, label, name, entity_id, evidence, method, confidence) values
      ('${session}', 'S1', 'Lisa Mateo', 'p:lisa-mateo', 'I''m Lisa Mateo', 'transcript', 0.7);
  `);
  const requests: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    requests.push(req);
    return { output: { speakers: [{ label: 'S3', name: 'Guy Johnson', role: null, evidence: 'S3]' }] }, meta: meta() };
  };
  await nameStreamSpeakers(db, { run });
  assert.doesNotMatch(requests[0].user, /- S1: Guy Johnson/, 'a linked voice is not offered candidates');
  assert.deepEqual((await db.query(`select dropped from llm_calls`)).rows, [{ dropped: ['label S3: evidence is not three words of one transcript line'] }]);
}));

test('an unnamed speaker the box pushed does not stop naming, and is not listed as a name already given', () => withSchema('speaker_unnamed_test', async (db) => {
  const session = '00000000-0000-0000-0000-00000000000b';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, started_at, status) values ('${session}', 'bb', 'v', '2026-12-01T10:00:00Z', 'live');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${session}', 1, 0, 2, 'I''m Guy Johnson.', 'S1'),
      ('${session}', 2, 3, 6, 'Thanks, Guy. Rates will fall.', 'S2');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', '${session}');
    -- The box hears a voice before it names it, so it pushes the row with no name (web/lib/box.ts).
    insert into stream_speakers (session_id, label, name, role, evidence, method) values ('${session}', 'S2', null, null, null, null);
  `);
  const requests: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    requests.push(req);
    return { output: { speakers: [{ label: 'S1', name: 'Guy Johnson', role: null, evidence: "I'm Guy Johnson." }] }, meta: meta() };
  };
  const r = await nameStreamSpeakers(db, { run });
  assert.deepEqual([r.calls, r.named, r.errors], [1, 1, 0]);
  assert.ok(!JSON.stringify(requests[0]).includes('S2 = null'), 'an unnamed voice is not a name already given');
  assert.deepEqual((await db.query(`select label, name from stream_speakers order by label`)).rows, [{ label: 'S1', name: 'Guy Johnson' }, { label: 'S2', name: null }]);
}));
