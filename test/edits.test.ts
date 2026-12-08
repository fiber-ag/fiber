import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import { markNoise, markReextract, mergeClaims, reassignSpan, renameEntity, retractEdge, undoRevision } from '../src/edits.ts';
import { addAlias, retractSpeaker } from '../src/identity.ts';
import { withSchema } from './schema.ts';

const S = '00000000-0000-0000-0000-00000000000b';
const human = { actor: 'human:test', reason: 'test' };

// Article episode 1 (spans 1, 2) and stream episode 2 (spans 10, 11 by p:old as S1; 12 by p:other as S2).
// Claims 1 and 2 say the same thing (1 has two abouts), 3 is bearish, 4 and 5 are p:old's, 6 is p:other's.
async function seed(db: Db) {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1), ('s-rss', 'rss', 'u', 1);
    insert into stream_sessions (id, source_id, video_id, status) values ('${S}', 'bb', 'v', 'stopped');
    insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana'), ('t:rates', 'topic', 'Rates'),
      ('p:old', 'person', 'Old'), ('p:new', 'person', 'New'), ('p:other', 'person', 'Other');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 's-rss', 'article', 'u', 'a', null), (2, 'bb', 'stream', 'u', 's', '${S}');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at, voice_label, noise, person_id, person_confidence) values
      (1, 1, 0, 'SOL will rally.', 0, 1, '2026-12-01', null, null, null, null),
      (2, 1, 1, 'Solana will rally.', 0, 1, '2026-12-01', null, null, null, null),
      (10, 2, 0, 'Rates will fall.', 0, 1, '2026-12-01', 'S1', 'conversation', 'p:old', 0.7),
      (11, 2, 1, 'Really, they fall.', 0, 1, '2026-12-01', 'S1', 'conversation', 'p:old', 0.7),
      (12, 2, 2, 'Rates are falling.', 0, 1, '2026-12-01', 'S2', 'conversation', 'p:other', 0.7);
    insert into stream_speakers (session_id, label, name, entity_id, evidence, method, confidence) values ('${S}', 'S1', 'Old', 'p:old', 'I am Old', 'transcript', 0.7);
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values
      (101, 'arguments', 'v4', 't', '', 'episode', '1'), (102, 'arguments', 'stream-v3', 't', '', 'window', '2:0'), (103, 'arguments', 'v4', 't', '', 'episode', '9');
    insert into claims (id, statement, stance, stance_entity_id, certainty, first_said_at, call_id) values
      (1, 'SOL will rally', 'bullish', 'cg:solana', 'likely', '2026-12-01T10:00Z', 101), (2, 'Solana will rally', 'bullish', 'cg:solana', 'likely', '2026-12-01T11:00Z', 103),
      (3, 'SOL will crash', 'bearish', 'cg:solana', 'likely', '2026-12-01T10:00Z', 101), (4, 'Rates will fall', null, null, 'likely', '2026-12-01T10:00Z', 102),
      (5, 'Rates fall', null, null, 'likely', '2026-12-01T10:00Z', 102), (6, 'Rates are falling', null, null, 'likely', '2026-12-01T09:00Z', 102);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
      ('claim', '1', 'about', 'entity', 'cg:solana', '{}'), ('claim', '1', 'about', 'entity', 't:rates', '{}'),
      ('claim', '2', 'about', 'entity', 'cg:solana', '{}'), ('claim', '3', 'about', 'entity', 'cg:solana', '{}'),
      ('claim', '4', 'about', 'entity', 't:rates', '{}'), ('claim', '5', 'about', 'entity', 't:rates', '{}'), ('claim', '6', 'about', 'entity', 't:rates', '{}'),
      ('claim', '1', 'evidenced_by', 'span', '1', '{"attribution":"reported"}'), ('claim', '2', 'evidenced_by', 'span', '2', '{"attribution":"reported"}'),
      ('claim', '3', 'evidenced_by', 'span', '1', '{"attribution":"reported"}'),
      ('claim', '4', 'evidenced_by', 'span', '10', '{"attribution":"primary"}'),
      ('claim', '5', 'evidenced_by', 'span', '10', '{"attribution":"primary"}'), ('claim', '5', 'evidenced_by', 'span', '11', '{"attribution":"primary"}'),
      ('claim', '6', 'evidenced_by', 'span', '12', '{"attribution":"primary"}'),
      ('entity', 'p:old', 'voices', 'claim', '4', '{}'), ('entity', 'p:old', 'voices', 'claim', '5', '{}'), ('entity', 'p:other', 'voices', 'claim', '6', '{}'),
      ('claim', '3', 'attacks', 'claim', '1', '{}');
  `);
}

// What a reader sees: active edges, claim status and flags, span speakers and labels, names, speaker links.
export const DIGEST = `select md5(string_agg(x, ',' order by x)) as d from (
  select src_kind || ':' || src_id || ' ' || rel || ' ' || dst_kind || ':' || dst_id from edges where retracted_at is null
  union all select 'c' || id || status || coalesce(reextract, '') from claims
  union all select 's' || id || coalesce(person_id, '') || coalesce(noise, '') from spans
  union all select 'e' || id || name from entities
  union all select 'ss' || label || coalesce(entity_id, '') || (retracted_at is null)::text from stream_speakers) t(x)`;
const digest = async (db: Db) => (await db.query(DIGEST)).rows[0].d as string;
const edgeId = async (db: Db, where: string) => (await db.query(`select id::text from edges where retracted_at is null and ${where}`)).rows[0].id as string;
const voices = async (db: Db, claim: string) => (await db.query(
  `select src_id from edges where rel = 'voices' and dst_id = $1 and retracted_at is null order by src_id`, [claim])).rows.map((r) => r.src_id);

test('each edit writes one revision and undo restores the graph', () => withSchema('edits_roundtrip', async (db) => {
  await seed(db);
  const edits: [string, () => Promise<unknown>][] = [
    ['merge_claims', () => mergeClaims(db, '2', '1', human)],
    ['retract_edge', async () => retractEdge(db, await edgeId(db, `src_id = '1' and dst_id = 't:rates'`), human)],
    ['rename_entity', () => renameEntity(db, 'p:old', 'Old Guy', human)],
    ['reassign_span', () => reassignSpan(db, '10', 'p:new', human)],
    ['mark_noise', () => markNoise(db, '10', 'promo', human)],
    ['reextract_claim', () => markReextract(db, '1', human)],
    ['retract_speaker', () => retractSpeaker(db, S, 'S1', { ...human, to: 'p:new' })],
    ['add_alias', () => addAlias(db, 'p:old', 'p:new', human)],
  ];
  for (const [edit, apply] of edits) {
    const before = await digest(db);
    const n = (await db.query('select count(*)::int n from revisions')).rows[0].n;
    await apply();
    const revs = (await db.query('select id::text, edit from revisions order by revisions.id')).rows;
    assert.equal(revs.length, n + 1, edit);
    assert.equal(revs.at(-1).edit, edit);
    assert.notEqual(await digest(db), before, `${edit} changed something`);
    await undoRevision(db, revs.at(-1).id, human);
    assert.equal(await digest(db), before, `undo of ${edit} restores the graph`);
    assert.ok((await db.query('select undone_at from revisions where id = $1', [revs.at(-1).id])).rows[0].undone_at, `${edit} is marked undone`);
  }
  assert.equal((await db.query(`select count(*)::int n from revisions where edit in ('undo', 'retract_alias')`)).rows[0].n, edits.length);
}));

test('mergeClaims refuses what checkPair refuses, and keeps the earlier claim', () => withSchema('edits_merge', async (db) => {
  await seed(db);
  await assert.rejects(mergeClaims(db, '1', '3', human), /stance differs/);
  assert.equal((await db.query('select count(*)::int n from revisions')).rows[0].n, 0);
  await mergeClaims(db, '2', '1', human);
  assert.deepEqual((await db.query(`select id, status from claims where id in ('1', '2') order by id`)).rows, [{ id: '1', status: 'live' }, { id: '2', status: 'merged' }]);
  await assert.rejects(mergeClaims(db, '1', '2', human), /not both live/);
}));

test('retractEdge refuses the last about and a same_as', () => withSchema('edits_retract', async (db) => {
  await seed(db);
  await assert.rejects(retractEdge(db, await edgeId(db, `src_id = '2' and rel = 'about'`), human), /last about/);
  await mergeClaims(db, '1', '2', human);
  await assert.rejects(retractEdge(db, await edgeId(db, `rel = 'same_as'`), human), /same_as/);
}));

test('undo refuses an undone revision, an undo, and one with a later edit on its target', () => withSchema('edits_undo_guard', async (db) => {
  await seed(db);
  const a = (await renameEntity(db, 'p:old', 'Bee', human)).revisionId;
  const b = (await renameEntity(db, 'p:old', 'Cee', human)).revisionId;
  await assert.rejects(undoRevision(db, a, human), new RegExp(`later revision ${b}`));
  const u = (await undoRevision(db, b, human)).revisionId;
  await assert.rejects(undoRevision(db, b, human), /already undone/);
  await assert.rejects(undoRevision(db, u, human), /undo/);
  await undoRevision(db, a, human);
  assert.equal((await db.query(`select name from entities where id = 'p:old'`)).rows[0].name, 'Old');
}));

test('reassignSpan moves the voice on a merged claim too, and keeps a voice the person still has on another span', () => withSchema('edits_span', async (db) => {
  await seed(db);
  const merge = (await mergeClaims(db, '6', '4', human)).revisionId;
  await reassignSpan(db, '10', 'p:new', human);
  assert.deepEqual(await voices(db, '4'), ['p:new']);
  assert.deepEqual(await voices(db, '6'), ['p:new', 'p:other']);
  assert.deepEqual(await voices(db, '5'), ['p:new', 'p:old'], 'p:old still speaks span 11 of claim 5');
  assert.deepEqual((await db.query('select id from claims where reextract is not null order by id')).rows.map((r) => r.id), ['5'],
    'claim 6 cites span 10 only through the merge copy: its own source did not change');
  await undoRevision(db, merge, human);
  assert.deepEqual(await voices(db, '4'), ['p:new'], 'the loser comes back with the right speaker');
  assert.deepEqual(await voices(db, '6'), ['p:other'], 'the voice that came with the merge leaves with it');
}));

test('undoing a merge takes back what the loser had absorbed from an earlier merge', () => withSchema('edits_chain', async (db) => {
  await seed(db);
  await db.query(`insert into claims (id, statement, stance, stance_entity_id, certainty, first_said_at, call_id) values (7, 'SOL to rally', 'bullish', 'cg:solana', 'likely', '2026-12-01T12:00Z', 103);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('claim', '7', 'about', 'entity', 'cg:solana', '{}'), ('claim', '7', 'evidenced_by', 'span', '11', '{"attribution":"reported"}')`);
  await mergeClaims(db, '2', '7', human);
  const top = (await mergeClaims(db, '1', '2', human)).revisionId;
  assert.equal((await db.query(`select count(*)::int n from edges where src_id = '1' and dst_id = '11' and retracted_at is null`)).rows[0].n, 1);
  await undoRevision(db, top, human);
  assert.equal((await db.query(`select count(*)::int n from edges where (src_id = '1' or dst_id = '1') and meta ? 'merged_from' and retracted_at is null`)).rows[0].n, 0,
    'claim 1 keeps nothing from 2 or 7');
  assert.equal((await db.query(`select count(*)::int n from edges where src_id = '2' and dst_id = '11' and retracted_at is null`)).rows[0].n, 1, '2 keeps what 7 gave it');
  assert.deepEqual((await db.query(`select id, status from claims where id in ('2', '7') order by id`)).rows, [{ id: '2', status: 'live' }, { id: '7', status: 'merged' }]);
}));

test('reassignSpan from nobody adds the voice and flags the claim', () => withSchema('edits_span_null', async (db) => {
  await seed(db);
  await db.query(`update spans set person_id = null where id = 12; update edges set retracted_at = now() where rel = 'voices' and dst_id = '6'`);
  await reassignSpan(db, '12', 'p:new', human);
  assert.deepEqual(await voices(db, '6'), ['p:new']);
  assert.ok((await db.query(`select reextract from claims where id = 6`)).rows[0].reextract);
}));

test('a noise edit keeps an earlier flag, and its undo is refused once the claims were re-read', () => withSchema('edits_noise_flags', async (db) => {
  await seed(db);
  await markReextract(db, '4', { actor: 'human:test', reason: 'asked first' });
  const noise = (await markNoise(db, '10', 'promo', human)).revisionId;
  assert.deepEqual((await db.query(`select id, reextract from claims where id in (4, 5) order by id`)).rows.map((r) => [r.id, r.reextract.slice(0, 10)]),
    [['4', 'asked firs'], ['5', 'span 10 ma']]);
  await undoRevision(db, noise, human);
  assert.equal((await db.query(`select reextract from claims where id = 4`)).rows[0].reextract, 'asked first', 'the earlier flag stays');
  const again = (await markNoise(db, '10', 'promo', human)).revisionId;
  await db.query(`update claims set status = 'retracted' where id = 5`);
  await assert.rejects(undoRevision(db, again, human), /re-extracted/);
}));
