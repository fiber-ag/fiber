import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RunClaude } from '../src/llm.ts';
import { writeSet } from '../src/pipeline/evals.ts';
import { addLesson, listLessons, mineLessons, parseScope, setLessonStatus } from '../src/pipeline/memory.ts';
import { reviewOnce } from '../src/pipeline/review.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { ARTICLE_SQL, GOOD_DRAFT, meta, withSchema } from './schema.ts';

test('parseScope reads the four kinds and rejects the rest', () => {
  assert.deepEqual(parseScope('global'), { kind: 'global', id: null });
  assert.deepEqual(parseScope('entity:cg:bitcoin'), { kind: 'entity', id: 'cg:bitcoin' });
  assert.deepEqual(parseScope('episode:20'), { kind: 'episode', id: '20' });
  assert.throws(() => parseScope('entity'), /scope must be/);
  assert.throws(() => parseScope('entity:'), /scope must be/);
  assert.throws(() => parseScope('topic:x'), /scope must be/);
});

test('a lesson moves from active to retired or promoted once, with a reason', () => withSchema('memory_status', async (db) => {
  const a = await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'Dormant coins moving are flows.' });
  const b = await addLesson(db, { agent: 'arguments', scope: parseScope('source:theblock'), body: 'x' });
  assert.equal(await setLessonStatus(db, a, 'promoted', 'arguments v5'), true);
  assert.equal(await setLessonStatus(db, a, 'retired', 'late'), false, 'only active lessons change');
  assert.equal(await setLessonStatus(db, '999999', 'retired', 'gone'), false);
  await assert.rejects(setLessonStatus(db, b, 'retired', ''), /reason/);
  assert.deepEqual((await listLessons(db, { status: 'promoted' })).map((l) => [l.id, l.reason, l.origin]), [[a, 'arguments v5', 'human']]);
  assert.deepEqual((await listLessons(db, { agent: 'arguments' })).map((l) => l.id), [b, a], 'newest first');
  await assert.rejects(db.query(`insert into memories (agent_id, scope_kind, scope_id, body, origin) values ('arguments', 'global', 'x', 'b', 'human')`));
}));

const argsRun: RunClaude = async () => ({ output: GOOD_DRAFT, meta: meta() });
// Review v2 answers for every key; `fail` maps a key to the criterion it fails and the note.
const reviewRun = (fail: Record<string, [string, string]>): RunClaude => async (req) => {
  const keys: string[] = (req.schema as any).properties.reviews.items.properties.key.enum;
  return {
    output: {
      reviews: keys.map((key) => ({
        key, grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true,
        ...(fail[key] ? { [fail[key][0]]: false } : {}), note: fail[key]?.[1] ?? '',
      })),
    },
    meta: meta(0.02),
  };
};
// An eval set directory: empty (no file) or holding one example per given episode id.
async function setDir(episodes: string[] = []): Promise<URL> {
  const dir = pathToFileURL(await mkdtemp(join(tmpdir(), 'fiber-memory-')) + '/');
  if (episodes.length) await writeSet('arguments', { stage: 'arguments', created_at: '', examples: episodes.map((id) => ({ key: `e${id}` })) as any }, dir);
  return dir;
}
const episodeId = async (db: any) => (await db.query(`select id::text from episodes`)).rows[0].id as string;

test('mineLessons turns failing production verdicts into scoped lessons once', () => withSchema('memory_mine', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: argsRun, streams: false });
  const dir = await setDir();
  const r = await reviewOnce(db, { run: reviewRun({ c2: ['target', 'Target should be price.'], c1: ['grounded', 'Span 1 does not say March.'] }), dir });
  assert.equal(r.lessons, 2);
  const ep = await episodeId(db);
  const got = (await listLessons(db)).map((l) => [l.agent_id, l.scope_kind, l.scope_id, l.origin, l.body, (l.example as any).failed]);
  assert.deepEqual(got.sort(), [
    ['arguments', 'entity', 'cg:solana', 'review', 'On "c2": Target should be price.', ['target']],
    ['arguments', 'episode', ep, 'review', 'On "c1": Span 1 does not say March.', ['grounded']],
  ]);
  assert.deepEqual(await mineLessons(db, { dir }), { created: 0, skipped: 0 }, 'idempotent');
  // An eval review of the same draft never mines.
  await db.query(`insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input, output)
    select 'review', 'eval', 'arguments-call:' || subject_id, prompt_version, model, input, output from llm_calls where step = 'review'`);
  assert.deepEqual(await mineLessons(db, { dir }), { created: 0, skipped: 0 });
}));

test('mineLessons skips reviews of eval-set episodes and uses the criteria when the note is empty', () => withSchema('memory_skip', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: argsRun, streams: false });
  const ep = await episodeId(db);
  const r = await reviewOnce(db, { run: reviewRun({ c2: ['no_outlet', ''] }), dir: await setDir([ep]) });
  assert.equal(r.lessons, 0);
  assert.deepEqual(await mineLessons(db, { dir: await setDir([ep]) }), { created: 0, skipped: 1 });
  assert.deepEqual(await mineLessons(db, { dir: await setDir() }), { created: 1, skipped: 0 });
  assert.equal((await listLessons(db))[0].body, 'On "c2": fails no_outlet');
}));
