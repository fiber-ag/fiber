import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { EntityId } from '../src/claim.ts';
import type { RunClaude } from '../src/llm.ts';
import type { ArgumentsDraft, EpisodeInput } from '../src/pipeline/arguments.ts';
import { evalArguments, evalReview, readSet, seedArgumentsSet, writeSet, type ArgumentsExample, type Label } from '../src/pipeline/evals.ts';
import { addLesson, parseScope } from '../src/pipeline/memory.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { ARTICLE_SQL, GOOD_DRAFT, meta, withSchema } from './schema.ts';

const at = new Date('2026-12-01T10:00:00Z');
const input: EpisodeInput = {
  episode: { id: '7', source_id: 's-rss', kind: 'article', title: 'Markets update', url: 'https://example.com/a1', published_at: at },
  spans: [
    { id: '1', ord: 0, text: 'Markets update', char_start: 0, char_end: 14, said_at: at },
    { id: '2', ord: 1, text: 'Powell said rate cut ahead.', char_start: 0, char_end: 27, said_at: at },
    { id: '3', ord: 2, text: 'SOL rallied.', char_start: 29, char_end: 41, said_at: at },
  ],
  candidates: [
    { id: 'cg:solana' as EntityId, name: 'Solana', type: 'asset' },
    { id: 'p:powell' as EntityId, name: 'Powell', type: 'person' },
    { id: 't:rates' as EntityId, name: 'Rates', type: 'topic' },
  ],
};
const label = (by: string): Label => ({ grounded: true, faithful: true, entities: true, target: true, no_outlet: true, by });
const example: ArgumentsExample = { key: 'e1', input, reference: GOOD_DRAFT as ArgumentsDraft, ref_call_id: '1', labels: { c1: label('theo'), c2: label('model') } };

// Answers an arguments call with GOOD_DRAFT and a review call with verdicts for every claim, failing no_outlet on c2.
const run: RunClaude = async (req) => {
  const reviews = (req.schema as any).properties.reviews;
  if (!reviews) return { output: GOOD_DRAFT, meta: meta(0.01) };
  const keys: string[] = reviews.items.properties.key.enum;
  return { output: { reviews: keys.map((key) => ({ key, grounded: true, faithful: true, entities: true, target: true, no_outlet: key !== 'c2', note: '' })) }, meta: meta(0.02) };
};

async function setDir(examples: ArgumentsExample[]): Promise<URL> {
  const dir = pathToFileURL(await mkdtemp(join(tmpdir(), 'fiber-evals-')) + '/');
  await writeSet('arguments', { stage: 'arguments', created_at: at.toISOString(), examples }, dir);
  return dir;
}
const pick = (o: Record<string, unknown>, ...ks: string[]) => Object.fromEntries(ks.map((k) => [k, o[k]]));

test('readSet revives dates and hashes the file', async () => {
  const { set, hash } = await readSet<ArgumentsExample>('arguments', await setDir([example]));
  assert.ok(set.examples[0].input.spans[0].said_at instanceof Date);
  assert.ok(set.examples[0].input.episode.published_at instanceof Date);
  assert.match(hash, /^[0-9a-f]{12}$/);
});

test('evalArguments scores a prompt version on the set, caches calls, and never touches the graph', () => withSchema('evals_args', async (db) => {
  const dir = await setDir([example]);
  const first = await evalArguments(db, { version: 'v1', run, dir });
  assert.equal(first.calls, 2, 'one arguments call and one review call');
  assert.deepEqual(pick(first.scores, 'episodes', 'drafted', 'filed', 'dropped', 'reviewed', 'pass', 'no_outlet'),
    { episodes: 1, drafted: 3, filed: 2, dropped: 2, reviewed: 2, pass: 0.5, no_outlet: 0.5 });
  const again = await evalArguments(db, { version: 'v1', run, dir });
  assert.equal(again.calls, 0);
  assert.deepEqual(again.scores, first.scores);
  const runs = (await db.query('select stage, prompt_version, judge_version, n from eval_runs order by id')).rows;
  assert.deepEqual(runs, [1, 2].map(() => ({ stage: 'arguments', prompt_version: 'v1', judge_version: 'v2', n: 1 })));
  assert.equal((await db.query('select 1 from claims union all select 1 from edges')).rowCount, 0);
  assert.deepEqual((await db.query(`select subject_kind, subject_id, dropped from llm_calls where step = 'arguments'`)).rows,
    [{ subject_kind: 'eval', subject_id: 'arguments:e1', dropped: ['quote not in span 2', 'claim c3: no evidence'] }]);
}));

test('evalArguments with context keys calls by the context it saw and records the lessons', () => withSchema('evals_ctx', async (db) => {
  const dir = await setDir([example]);
  const off = await evalArguments(db, { version: 'v1', run, dir });
  assert.equal(off.lessons, null);
  assert.equal((await evalArguments(db, { version: 'v1', run, dir, context: true })).calls, 0, 'empty context reuses the no-context call');
  const lessonId = await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'Dormant coins moving are flows.' });
  const on = await evalArguments(db, { version: 'v1', run, dir, context: true });
  assert.equal(on.calls, 2, 'a new arguments call and its review');
  assert.deepEqual(on.lessons, [lessonId]);
  assert.equal((await evalArguments(db, { version: 'v1', run, dir, context: true })).calls, 0, 'same context, cached');
  await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'another' });
  assert.equal((await evalArguments(db, { version: 'v1', run, dir, context: true })).calls, 2, 'new lesson, new subject');
  assert.deepEqual((await db.query('select lessons from eval_runs order by id')).rows.map((r) => r.lessons?.length ?? null), [null, 0, 1, 1, 2]);
  const calls = (await db.query(`select subject_id, context from llm_calls where step = 'arguments' order by id`)).rows;
  assert.equal(calls[0].subject_id, 'arguments:e1');
  assert.match(calls[1].subject_id, /^arguments:e1:ctx:[0-9a-f]{8}$/);
  assert.deepEqual(calls[1].context.lessons, [lessonId]);
}));

test('evalReview measures agreement only on labels a person checked', () => withSchema('evals_review', async (db) => {
  const r = await evalReview(db, { version: 'v1', run, dir: await setDir([example]) });
  assert.deepEqual(pick(r.scores, 'labeled', 'agree', 'false_pass', 'false_fail'), { labeled: 1, agree: 1, false_pass: 0, false_fail: 0 });
  assert.equal(r.judge_version, null);
}));

test('seedArgumentsSet freezes production v1 calls with model labels and keeps a person\'s edits', () => withSchema('evals_seed', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run, version: 'v1' });
  const dir = await setDir([]);
  const set = await seedArgumentsSet(db, { run, dir });
  assert.equal(set.examples.length, 1);
  const [ex] = set.examples;
  assert.deepEqual(ex.reference, GOOD_DRAFT);
  assert.deepEqual(Object.keys(ex.labels).sort(), ['c1', 'c2'], 'only claims the merge keeps get labels');
  assert.equal(ex.labels.c2.no_outlet, false);
  assert.ok(Object.values(ex.labels).every((l) => l.by === 'model'));

  const file = new URL('arguments.json', dir);
  const edited = JSON.parse(await readFile(file, 'utf8'));
  edited.examples[0].labels.c2 = { ...edited.examples[0].labels.c2, no_outlet: true, by: 'theo' };
  await writeFile(file, JSON.stringify(edited));
  const again = await seedArgumentsSet(db, { run, dir });
  assert.equal(again.examples.length, 1);
  assert.deepEqual(pick(again.examples[0].labels.c2, 'no_outlet', 'by'), { no_outlet: true, by: 'theo' });
}));

test('seedArgumentsSet refuses to overwrite a broken set file', () => withSchema('evals_broken', async (db) => {
  const dir = await setDir([]);
  await writeFile(new URL('arguments.json', dir), '{ not json');
  await assert.rejects(seedArgumentsSet(db, { run, dir }), SyntaxError);
  assert.equal(await readFile(new URL('arguments.json', dir), 'utf8'), '{ not json');
}));
