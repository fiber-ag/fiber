import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import { addAlias, retractAlias, retractSpeaker } from '../src/identity.ts';
import type { RunClaude } from '../src/llm.ts';
import { assignSpeakers, nameStreamSpeakers } from '../src/pipeline/speaker.ts';
import { matchVoices } from '../src/pipeline/voiceprints.ts';
import { withSchema } from './schema.ts';

const S = '00000000-0000-0000-0000-00000000000a';
const human = { actor: 'human:test', reason: 'speech-to-text misspelling' };

// One stream session: S1's turn 0 voices claim 1 (primary); turn 1 is a host reading news, reported in claim 2.
async function seed(db: Db, person = 'p:parmi-olson', name = 'Parmi Olson') {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, status) values ('${S}', 'bb', 'v', 'stopped');
    insert into entities (id, type, name, meta) values ('${person}', 'person', '${name}', '{"origin":"speaker"}'), ('cg:bitcoin', 'asset', 'Bitcoin', '{}'),
      ('p:lisa-mateo', 'person', 'Lisa Mateo', '{}');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', '${S}');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at, voice_label, noise, person_id, person_confidence) values
      (10, 1, 0, 'AI stocks will fall.', 0, 1, now(), 'S1', 'conversation', '${person}', 0.7),
      (11, 1, 1, 'Reuters says bitcoin fell.', 0, 1, now(), 'S1', 'conversation', '${person}', 0.7);
    insert into stream_speakers (session_id, label, name, entity_id, evidence, method, confidence) values ('${S}', 'S1', '${name}', '${person}', 'I''m ${name}', 'transcript', 0.7);
    insert into session_voices (session_id, label, embedding, n) values ('${S}', 'S1', '{1,0}', 9);
    insert into voiceprints (person_id, embedding, session, label, n) values ('${person}', '{1,0}', '${S}', 'S1', 9);
    insert into claims (id, statement, stance, certainty, first_said_at) values (1, 'AI stocks fall', 'bearish', 'likely', now()), (2, 'BTC fell', 'bearish', 'certain', now());
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
      ('claim', '1', 'evidenced_by', 'span', '10', '{"attribution":"primary"}'),
      ('claim', '2', 'evidenced_by', 'span', '11', '{"attribution":"reported"}'),
      ('entity', '${person}', 'voices', 'claim', '1', '{}'),
      ('claim', '2', 'about', 'entity', 'cg:bitcoin', '{}');
  `);
}
const voicesOf = async (db: Db, claim: string) => (await db.query(
  `select src_id from edges where rel = 'voices' and dst_id = $1 and retracted_at is null order by src_id`, [claim])).rows.map((r) => r.src_id);

test('addAlias moves a misspelled speaker to the right person, and retractAlias puts it back', () => withSchema('identity_alias', async (db) => {
  await seed(db);
  const r = await addAlias(db, 'p:parmi-olson', 'p:parmy-olson', { ...human, name: 'Parmy Olson' });
  assert.deepEqual(r.moved, { spans: 2, speakers: 1, edges: 1 });
  assert.deepEqual((await db.query(`select type, name, meta from entities where id = 'p:parmy-olson'`)).rows,
    [{ type: 'person', name: 'Parmy Olson', meta: { origin: 'human' } }]);
  assert.deepEqual((await db.query(`select distinct person_id from spans`)).rows, [{ person_id: 'p:parmy-olson' }]);
  assert.deepEqual((await db.query(`select entity_id from stream_speakers`)).rows, [{ entity_id: 'p:parmy-olson' }]);
  assert.deepEqual(await voicesOf(db, '1'), ['p:parmy-olson']);
  assert.equal((await db.query(`select count(*)::int n from edges where rel = 'voices' and retracted_at is not null`)).rows[0].n, 1);
  assert.deepEqual((await db.query(`select target_table, actor, reason from revisions`)).rows,
    [{ target_table: 'edges', actor: 'human:test', reason: 'speech-to-text misspelling' }]);

  assert.equal(await retractAlias(db, 'p:parmi-olson', { actor: 'human:test', reason: 'wrong person' }), true);
  assert.deepEqual((await db.query(`select distinct person_id from spans`)).rows, [{ person_id: 'p:parmi-olson' }]);
  assert.deepEqual((await db.query(`select entity_id from stream_speakers`)).rows, [{ entity_id: 'p:parmi-olson' }]);
  assert.deepEqual(await voicesOf(db, '1'), ['p:parmi-olson']);
  assert.equal((await db.query(`select count(*)::int n from edges where rel = 'alias_of' and retracted_at is null`)).rows[0].n, 0);
  assert.deepEqual((await db.query(`select undone_at is not null as undone from revisions order by id`)).rows, [{ undone: true }, { undone: false }]);
  assert.equal(await retractAlias(db, 'p:parmi-olson', human), false, 'nothing left to retract');
}));

test('revisions carry their edit', () => withSchema('identity_edit_kind', async (db) => {
  await seed(db);
  await addAlias(db, 'p:parmi-olson', 'p:parmy-olson', { ...human, name: 'Parmy Olson' });
  await retractAlias(db, 'p:parmi-olson', human);
  assert.deepEqual((await db.query(`select edit from revisions order by id`)).rows.map((r) => r.edit), ['add_alias', 'retract_alias']);
}));

test('retractAlias drops the voiceprint the alias built for the target', () => withSchema('identity_alias_print', async (db) => {
  await seed(db);
  await addAlias(db, 'p:parmi-olson', 'p:parmy-olson', { ...human, name: 'Parmy Olson' });
  await db.query(`insert into voiceprints (person_id, embedding, session, label, n) values ('p:parmy-olson', '{1,0}', '${S}', 'S1', 9)`);
  await retractAlias(db, 'p:parmi-olson', human);
  assert.deepEqual((await db.query(`select person_id from voiceprints order by person_id`)).rows, [{ person_id: 'p:parmi-olson' }]);
}));

test('alias chains join the end of the chain; cycles, second aliases and type changes are refused', () => withSchema('identity_chain', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('p:a', 'person', 'A'), ('p:b', 'person', 'B'), ('p:c', 'person', 'C'),
    ('p:x', 'person', 'X'), ('cg:bitcoin', 'asset', 'Bitcoin')`);
  await addAlias(db, 'p:a', 'p:c', human);
  await addAlias(db, 'p:b', 'p:a', human);
  assert.deepEqual((await db.query(`select src_id, dst_id from edges where rel = 'alias_of' order by src_id`)).rows,
    [{ src_id: 'p:a', dst_id: 'p:c' }, { src_id: 'p:b', dst_id: 'p:c' }]);
  await assert.rejects(addAlias(db, 'p:c', 'p:a', human), /cycle/);
  await assert.rejects(addAlias(db, 'p:a', 'p:x', human), /already an alias/);
  await assert.rejects(addAlias(db, 'p:x', 'cg:bitcoin', human), /type/);
  await assert.rejects(addAlias(db, 'p:x', 'p:nobody', human), /no entity p:nobody/);
}));

test('retractSpeaker moves spans and voices, marks claims, and later passes keep it', () => withSchema('identity_speaker', async (db) => {
  await seed(db, 'p:guy-johnson', 'Guy Johnson');
  // A print stored under a name later aliased to Guy is read as Guy's, so it must go with the link.
  await db.query(`insert into entities (id, type, name) values ('p:guy-jonson', 'person', 'Guy Jonson');
    insert into voiceprints (person_id, embedding, session, label, n) values ('p:guy-jonson', '{1,0}', '${S}', 'S1', 3);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('entity', 'p:guy-jonson', 'alias_of', 'entity', 'p:guy-johnson')`);
  const r = await retractSpeaker(db, S, 'S1', { actor: 'human:test', reason: 'misheard', to: 'p:lisa-mateo' });
  assert.deepEqual(r, { spans: 2, voices: 1, claims: 1 });
  assert.deepEqual((await db.query(`select person_id, person_confidence, person_evidence from spans order by id`)).rows, [
    { person_id: 'p:lisa-mateo', person_confidence: 1, person_evidence: 'misheard' },
    { person_id: 'p:lisa-mateo', person_confidence: 1, person_evidence: 'misheard' },
  ]);
  assert.deepEqual(await voicesOf(db, '1'), ['p:lisa-mateo']);
  assert.deepEqual((await db.query(`select id, reextract from claims order by id`)).rows,
    [{ id: '1', reextract: 'speaker S1 of 00000000-0000-0000-0000-00000000000a retracted from p:guy-johnson: misheard' }, { id: '2', reextract: null }]);
  assert.equal((await db.query(`select count(*)::int n from voiceprints`)).rows[0].n, 0, 'the alias print of the old person goes too');
  assert.deepEqual((await db.query(`select target_table, target_id from revisions`)).rows, [{ target_table: 'stream_speakers', target_id: `${S}:S1` }]);

  // Nothing in the pipeline puts the old link back.
  await assignSpeakers(db);
  await matchVoices(db);
  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ('${S}', 1, 0, 2, 'I''m Guy Johnson.', 'S1')`);
  const run: RunClaude = async () => ({ output: { speakers: [{ label: 'S1', name: 'Guy Johnson', role: null, evidence: "I'm Guy Johnson." }] },
    meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0, error: null } });
  await nameStreamSpeakers(db, { run });
  assert.deepEqual((await db.query(`select name, entity_id, method from stream_speakers`)).rows, [{ name: 'Lisa Mateo', entity_id: 'p:lisa-mateo', method: 'human' }]);
  assert.deepEqual((await db.query(`select distinct person_id from spans`)).rows, [{ person_id: 'p:lisa-mateo' }]);
}));

test('retracting a speaker with no replacement clears its spans for good', () => withSchema('identity_speaker_null', async (db) => {
  await seed(db, 'p:guy-johnson', 'Guy Johnson');
  assert.deepEqual(await retractSpeaker(db, S, 'S1', { actor: 'human:test', reason: 'not him' }), { spans: 2, voices: 1, claims: 1 });
  assert.deepEqual(await voicesOf(db, '1'), []);
  assert.deepEqual((await db.query(`select name, entity_id from stream_speakers`)).rows, [{ name: 'Guy Johnson', entity_id: null }],
    'no reader can show the retracted person');
  await assignSpeakers(db);
  await matchVoices(db);
  assert.deepEqual((await db.query(`select distinct person_id from spans`)).rows, [{ person_id: null }]);
  await assert.rejects(retractSpeaker(db, S, 'S1', human), /no linked speaker/);
}));
