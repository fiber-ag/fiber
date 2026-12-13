import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assignSpeakers, speakerEntity } from '../src/pipeline/speaker.ts';
import { withSchema } from './schema.ts';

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

test('assignSpeakers links the names the box gave to people and sets person_id on conversation spans', () => withSchema('speaker_test', async (db) => {
  const session = '00000000-0000-0000-0000-00000000000a';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, started_at, status) values ('${session}', 'bb', 'v', '2026-12-01T10:00:00Z', 'live');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 't', '${session}');
    insert into spans (episode_id, ord, text, char_start, char_end, said_at, voice_label, noise) values
      (1, 0, 'I''m Guy Johnson.', 0, 1, now(), 'S1', 'conversation'),
      (1, 1, 'Rates will fall.', 0, 1, now(), 'S2', 'conversation'),
      (1, 2, 'Thanks, Ben.', 0, 1, now(), 'S3', 'conversation'),
      (1, 3, 'Subscribers can watch it on the hub.', 0, 1, now(), 'S1', 'promo');
    insert into stream_speakers (session_id, label, name, role, evidence, confidence, method) values
      ('${session}', 'S1', 'Guy Johnson', null, 'I''m Guy Johnson.', 0.92, 'transcript'),
      ('${session}', 'S2', 'Dana Reyes', 'Asset Manager, JP Morgan', 'DANA REYES ASSET MANAGER, JP MORGAN', 0.85, 'caption'),
      ('${session}', 'S3', 'Ben', null, 'Thanks, Ben.', 0.75, 'transcript'),
      ('${session}', 'S4', null, null, null, null, null),
      ('${session}', 'S5', 'Anwidi Bahugana', null, 'joined by Anwidi Bahugana', 0.9, 'transcript');
    -- A name from a video's description is spelt by the publisher, so it may make the person, as a caption name does.
    insert into stream_sessions (id, source_id, video_id, started_at, status) values ('00000000-0000-0000-0000-00000000000d', 'bb', 'v2', '2026-12-01T10:00:00Z', 'stopped');
    insert into stream_speakers (session_id, label, name, role, evidence, confidence, method) values
      ('00000000-0000-0000-0000-00000000000d', 'S9', 'Katrina Dudley', 'Franklin Templeton', '00:25:13 - Katrina Dudley, Franklin Templeton', 0.8, 'description');
    insert into entities (id, type, name, meta) values ('p:guy-johnson', 'person', 'Guy Johnson', '{"origin":"speaker"}');
  `);
  // A transcript name links to a person already known and never makes one: S5 stays unlinked.
  assert.deepEqual(await assignSpeakers(db), { linked: 3, assigned: 2 });
  assert.deepEqual((await db.query(`select id from entities where id like 'p:anwidi%'`)).rows, []);
  assert.deepEqual((await db.query(`select entity_id, method from stream_speakers where session_id = '00000000-0000-0000-0000-00000000000d'`)).rows,
    [{ entity_id: 'p:katrina-dudley', method: 'description' }]);
  // The box's own confidence in the name stays; the link to a person has a confidence of its own.
  assert.deepEqual((await db.query(`select label, entity_id, role, method, confidence, link_confidence from stream_speakers where session_id = '${session}' order by label`)).rows, [
    { label: 'S1', entity_id: 'p:guy-johnson', role: null, method: 'transcript', confidence: 0.92, link_confidence: 0.7 },
    { label: 'S2', entity_id: 'p:dana-reyes', role: 'Asset Manager, JP Morgan', method: 'caption', confidence: 0.85, link_confidence: 0.7 },
    { label: 'S3', entity_id: null, role: null, method: 'transcript', confidence: 0.75, link_confidence: null },
    { label: 'S4', entity_id: null, role: null, method: null, confidence: null, link_confidence: null },
    { label: 'S5', entity_id: null, role: null, method: 'transcript', confidence: 0.9, link_confidence: null },
  ]);
  assert.deepEqual((await db.query(`select voice_label, person_id, person_confidence, person_evidence from spans where person_id is not null order by ord`)).rows, [
    { voice_label: 'S1', person_id: 'p:guy-johnson', person_confidence: 0.7, person_evidence: "I'm Guy Johnson." },
    { voice_label: 'S2', person_id: 'p:dana-reyes', person_confidence: 0.7, person_evidence: 'DANA REYES ASSET MANAGER, JP MORGAN' },
  ]);
  assert.deepEqual(await assignSpeakers(db), { linked: 0, assigned: 0 });

  await db.query(`update stream_speakers set name = 'Tom Mackenzie', entity_id = null, method = 'caption' where label = 'S1'`);
  assert.deepEqual(await assignSpeakers(db), { linked: 1, assigned: 1 }, 'a renamed voice moves its turns to the new person');
  assert.deepEqual((await db.query(`select person_id from spans where voice_label = 'S1' and noise = 'conversation'`)).rows, [{ person_id: 'p:tom-mackenzie' }]);
}));
