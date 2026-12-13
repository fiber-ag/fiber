import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import { assignSpeakers } from '../src/pipeline/speaker.ts';
import { cosine, matchVoices, rankPeople, storeVoiceprints } from '../src/pipeline/voiceprints.ts';
import { withSchema } from './schema.ts';

const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';

// Session A is an earlier broadcast; session B is the one being identified, with one conversation turn by S2.
async function seed(db: Db) {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, status) values ('${A}', 'bb', 'v', 'stopped'), ('${B}', 'bb', 'v', 'live');
    insert into entities (id, type, name) values ('p:guy-johnson', 'person', 'Guy Johnson'), ('p:lisa-mateo', 'person', 'Lisa Mateo');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', '${B}');
    insert into spans (episode_id, ord, text, char_start, char_end, said_at, voice_label, noise) values
      (1, 0, 'Rates will fall.', 0, 1, now(), 'S2', 'conversation');
  `);
}
const print = (db: Db, person: string, embedding: number[], session = A) =>
  db.query(`insert into voiceprints (person_id, embedding, session, label, n) values ($1, $2, $3, 'S1', 5)`, [person, embedding, session]);
const voice = (db: Db, label: string, embedding: number[], n = 5, session = B) =>
  db.query(`insert into session_voices (session_id, label, embedding, n) values ($1, $2, $3, $4)`, [session, label, embedding, n]);
test('cosine and rankPeople', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([0, 0], [1, 0]), 0);
  const ranked = rankPeople([1, 0], [
    { person_id: 'p:a', name: 'A', embedding: [0, 1] }, { person_id: 'p:a', name: 'A', embedding: [1, 1] },
    { person_id: 'p:b', name: 'B', embedding: [1, 0.1] },
  ]);
  assert.deepEqual(ranked, [{ person_id: 'p:b', name: 'B', similarity: 0.995 }, { person_id: 'p:a', name: 'A', similarity: 0.707 }]);
});

test('a confident voice is named with no call, and its spans get the similarity as confidence', () => withSchema('vp_match', async (db) => {
  await seed(db);
  await print(db, 'p:guy-johnson', [1, 0, 0]);
  await voice(db, 'S2', [0.95, 0.1, 0]);
  assert.deepEqual(await matchVoices(db), { matched: 1 });
  await assignSpeakers(db);
  const sim = Math.round(cosine([1, 0, 0], [0.95, 0.1, 0]) * 1000) / 1000;
  const span = (await db.query(`select person_id, person_confidence, person_evidence from spans`)).rows[0];
  assert.equal(span.person_id, 'p:guy-johnson');
  assert.ok(Math.abs(span.person_confidence - sim) < 1e-6);
  assert.match(span.person_evidence, /^voiceprint 0\.99\d to p:guy-johnson/);
  assert.deepEqual((await db.query(`select method, name from stream_speakers`)).rows, [{ method: 'voiceprint', name: 'Guy Johnson' }]);
  assert.equal((await db.query(`select count(*)::int n from llm_calls`)).rows[0].n, 0);
  assert.deepEqual(await matchVoices(db), { matched: 0 }, 'a named voice is not matched again');
}));

test('a voice close to two people, or to nobody, stays unnamed', () => withSchema('vp_weak', async (db) => {
  await seed(db);
  await print(db, 'p:guy-johnson', [1, 0, 0]);
  await print(db, 'p:lisa-mateo', [0.97, 0.25, 0]);
  await voice(db, 'S2', [0.99, 0.12, 0]); // close to both
  await voice(db, 'S3', [0.6, -0.3, 0.74]); // 0.6 to Guy
  await voice(db, 'S4', [1, 0]); // another voice model's print
  assert.deepEqual(await matchVoices(db), { matched: 0 });
  assert.equal((await db.query(`select count(*)::int n from stream_speakers`)).rows[0].n, 0);
}));

test('a matched voice takes the role last given to that person, and a voice the box named from a caption is left alone', () => withSchema('vp_role', async (db) => {
  await seed(db);
  await print(db, 'p:guy-johnson', [1, 0, 0]);
  await print(db, 'p:lisa-mateo', [0, 1, 0]);
  await voice(db, 'S2', [1, 0, 0]);
  await voice(db, 'S3', [0, 1, 0]);
  await db.query(`insert into stream_speakers (session_id, label, name, role, entity_id, evidence, method, confidence) values
    ('${A}', 'S1', 'Guy Johnson', 'Anchor, Bloomberg', 'p:guy-johnson', 'GUY JOHNSON ANCHOR, BLOOMBERG', 'caption', 0.9),
    ('${B}', 'S2', null, null, null, null, null, null),
    ('${B}', 'S3', 'Dana Reyes', 'Asset Manager, JP Morgan', null, 'DANA REYES ASSET MANAGER, JP MORGAN', 'caption', 0.8)`);
  assert.deepEqual(await matchVoices(db), { matched: 1 });
  assert.deepEqual((await db.query(`select label, name, role, method from stream_speakers where session_id = '${B}' order by label`)).rows, [
    { label: 'S2', name: 'Guy Johnson', role: 'Anchor, Bloomberg', method: 'voiceprint' },
    { label: 'S3', name: 'Dana Reyes', role: 'Asset Manager, JP Morgan', method: 'caption' },
  ]);
}));

test('short voices and same-session prints are ignored', () => withSchema('vp_ignore', async (db) => {
  await seed(db);
  await print(db, 'p:guy-johnson', [1, 0, 0], B);
  await voice(db, 'S2', [1, 0, 0]);
  await voice(db, 'S3', [1, 0, 0], 2);
  await print(db, 'p:lisa-mateo', [0, 1, 0]);
  await voice(db, 'S5', [0, 1, 0], 2);
  assert.deepEqual(await matchVoices(db), { matched: 0 });
  assert.equal((await db.query(`select count(*)::int n from stream_speakers`)).rows[0].n, 0);
}));

test('a caption name stores a voiceprint, and linking it to a person keeps it a caption name', () => withSchema('vp_caption', async (db) => {
  await seed(db);
  await voice(db, 'S2', [0, 1, 0]);
  await db.query(`insert into stream_speakers (session_id, label, name, role, evidence, method, confidence) values
    ('${B}', 'S2', 'Lisa Mateo', 'Anchor, Bloomberg', 'LISA MATEO ANCHOR, BLOOMBERG', 'caption', 0.8)`);
  assert.deepEqual(await assignSpeakers(db), { linked: 1, assigned: 1 });
  assert.deepEqual(await storeVoiceprints(db), { stored: 1 });
  assert.deepEqual((await db.query(`select name, role, entity_id, method from stream_speakers`)).rows,
    [{ name: 'Lisa Mateo', role: 'Anchor, Bloomberg', entity_id: 'p:lisa-mateo', method: 'caption' }]);
  assert.deepEqual((await db.query(`select person_id, label from voiceprints`)).rows, [{ person_id: 'p:lisa-mateo', label: 'S2' }]);
}));

test('voiceprints come only from caption or human links, never from a transcript name or a voiceprint match', () => withSchema('vp_store', async (db) => {
  await seed(db);
  await voice(db, 'S1', [1, 0, 0]);
  await voice(db, 'S2', [0, 1, 0]);
  await voice(db, 'S3', [0, 0, 1]);
  await db.query(`insert into stream_speakers (session_id, label, name, entity_id, evidence, method, confidence) values
    ('${B}', 'S1', 'Guy Johnson', 'p:guy-johnson', 'GUY JOHNSON', 'caption', 0.7),
    ('${B}', 'S2', 'Lisa Mateo', 'p:lisa-mateo', 'voiceprint 0.9 to p:lisa-mateo', 'voiceprint', 0.9),
    ('${B}', 'S3', 'Lisa Mateo', 'p:lisa-mateo', 'Lisa here', 'transcript', 0.7),
    ('${B}', 'S4', 'Lisa Mateo', 'p:lisa-mateo', '00:10 - Lisa Mateo, Bloomberg', 'description', 0.8)`);
  await voice(db, 'S4', [0, 0.5, 0.5]);
  // A description name can sit on the wrong voice, so it stores no voiceprint, and a voiceprint guess never renames it.
  assert.deepEqual(await matchVoices(db), { matched: 0 });
  assert.deepEqual(await storeVoiceprints(db), { stored: 1 });
  await db.query(`update session_voices set embedding = '{0.9,0.1,0}', n = 9 where label = 'S1'`);
  await storeVoiceprints(db);
  assert.deepEqual((await db.query(`select person_id, embedding, label, n from voiceprints`)).rows,
    [{ person_id: 'p:guy-johnson', embedding: [0.9, 0.1, 0], label: 'S1', n: 9 }]);
}));

test('two labels of one session linked to one person store one voiceprint', () => withSchema('vp_dup', async (db) => {
  await seed(db);
  await voice(db, 'S1', [1, 0, 0], 4);
  await voice(db, 'S4', [0.9, 0.1, 0], 7);
  await db.query(`insert into stream_speakers (session_id, label, name, entity_id, evidence, method, confidence) values
    ('${B}', 'S1', 'Guy Johnson', 'p:guy-johnson', 'GUY JOHNSON', 'caption', 0.7),
    ('${B}', 'S4', 'Guy Johnson', 'p:guy-johnson', 'GUY JOHNSON', 'caption', 0.7)`);
  assert.deepEqual(await storeVoiceprints(db), { stored: 1 });
  assert.deepEqual((await db.query(`select label, n from voiceprints`)).rows, [{ label: 'S4', n: 7 }], 'the longer-heard voice wins');
}));

test('a name the transcript gave is never replaced by a voiceprint guess', () => withSchema('vp_keep_name', async (db) => {
  await seed(db);
  await print(db, 'p:guy-johnson', [1, 0, 0]);
  await voice(db, 'S2', [1, 0, 0]);
  await db.query(`insert into stream_speakers (session_id, label, name, evidence, method) values ('${B}', 'S2', 'Dana', 'Thanks, Dana', 'transcript')`);
  assert.deepEqual(await matchVoices(db), { matched: 0 });
  assert.deepEqual((await db.query(`select name, method from stream_speakers`)).rows, [{ name: 'Dana', method: 'transcript' }]);
}));

test('a voiceprint left by a name since corrected, taken away, or given by the transcript is removed', () => withSchema('vp_stale', async (db) => {
  await seed(db);
  await voice(db, 'S1', [1, 0, 0], 9);
  // S1 was first captioned as Guy Johnson, then as Lisa Mateo: only her print of that voice may stay.
  await print(db, 'p:guy-johnson', [1, 0, 0], B);
  await db.query(`insert into stream_speakers (session_id, label, name, entity_id, evidence, method, confidence) values
    ('${B}', 'S1', 'Lisa Mateo', 'p:lisa-mateo', 'LISA MATEO', 'caption', 0.8),
    ('${A}', 'S1', 'Guy Johnson', 'p:guy-johnson', 'I am Guy Johnson', 'transcript', 0.9)`);
  await print(db, 'p:guy-johnson', [0, 1, 0], A);
  await storeVoiceprints(db);
  assert.deepEqual((await db.query(`select person_id, session::text, n from voiceprints`)).rows, [{ person_id: 'p:lisa-mateo', session: B, n: 9 }]);
}));
