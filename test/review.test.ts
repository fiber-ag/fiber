import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntityId } from '../src/claim.ts';
import type { EpisodeInput } from '../src/pipeline/arguments.ts';
import { ARTICLE_SQL, GOOD_DRAFT, draftClaim, meta, withSchema } from './schema.ts';
import type { RunClaude } from '../src/llm.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { parseReview, reviewAgent, reviewMessage, reviewOnce, reviewSchema, scoreReviews, type ReviewInput, type Verdict } from '../src/pipeline/review.ts';

const input: EpisodeInput = {
  episode: { id: 'e1', source_id: 'rss:reuters', kind: 'article', title: 'Fed signals cut', url: 'https://x.test/a', published_at: new Date('2026-12-01T10:00:00Z') },
  spans: [
    { id: 's0', ord: 0, text: 'Fed signals cut', char_start: 0, char_end: 15, said_at: new Date('2026-12-01T10:00:00Z') },
    { id: 's1', ord: 1, text: 'Powell said a rate cut is coming in March.', char_start: 17, char_end: 59, said_at: new Date('2026-12-01T10:00:00Z') },
  ],
  candidates: [{ id: 't:rates' as EntityId, name: 'Interest rates', type: 'topic' }, { id: 'p:powell' as EntityId, name: 'Jerome Powell', type: 'person' }],
};
const fixture: ReviewInput = {
  input,
  claims: [{
    key: 'c1', statement: 'Powell says the Fed will cut rates in March 2027', stance: null, certainty: 'certain', condition: null, target: 'rates', prediction: null, kind: null,
    first_said_at: new Date('2026-12-01T10:00:00Z'), about: ['t:rates' as EntityId],
    evidence: [{ span: 1, span_id: 's1', quote: 'Powell said a rate cut is coming in March', attribution: 'reported', speaker: { entity_id: null, name: 'Powell', role: null } }],
  }],
};
export const verdict = (key: string, over: Partial<Verdict> = {}): Verdict =>
  ({ key, grounded: true, faithful: true, entities: true, target: true, no_outlet: true, note: '', ...over });

test('reviewMessage lists spans, candidates and each claim with its evidence', () => {
  const msg = reviewMessage(fixture);
  assert.ok(msg.includes('[1] Powell said a rate cut is coming in March.'));
  assert.ok(msg.includes('- t:rates | Interest rates | topic'));
  assert.ok(msg.includes('key: c1'));
  assert.ok(msg.includes('about: t:rates (Interest rates)'));
  assert.ok(msg.includes('[1] "Powell said a rate cut is coming in March" — Powell, reported'));
  assert.deepEqual((reviewSchema(fixture) as any).properties.reviews.items.properties.key.enum, ['c1']);
});

test('review store rejects answers whose keys do not match the claims', async () => {
  const agent = await reviewAgent('v1', { version: 'v1', body: 'test' });
  const ok = verdict('c1');
  assert.deepEqual(await agent.store(null as any, '1', fixture, [ok]), [ok]);
  await assert.rejects(agent.store(null as any, '1', fixture, []), /reviews do not match claims/);
  await assert.rejects(agent.store(null as any, '1', fixture, [ok, ok]), /reviews do not match claims/);
  await assert.rejects(agent.store(null as any, '1', fixture, [verdict('c9')]), /reviews do not match claims/);
  assert.throws(() => parseReview({}), /no reviews array/);
});

test('review v1 scores five criteria; v2 also scores the prediction on its own', async () => {
  const fields = async (v: string) => Object.keys(((await reviewAgent(v, { version: v, body: 'test' })).schema(fixture) as any).properties.reviews.items.properties);
  assert.ok(!(await fields('v1')).includes('prediction'));
  assert.ok((await fields('v2')).includes('prediction'));
  const s = scoreReviews([{ drafted: 2, filed: 2, dropped: 0, error: false, verdicts: [verdict('c1', { prediction: true }), verdict('c2', { prediction: false })] }]);
  assert.equal(s.prediction, 0.5);
  assert.equal(s.target, 1);
  assert.equal(s.pass, 0.5, 'a failed prediction fails the claim');
});

test('scoreReviews rates each criterion over reviewed claims and counts episodes', () => {
  const s = scoreReviews([
    { drafted: 2, filed: 2, dropped: 0, error: false, verdicts: [verdict('c1'), verdict('c2', { no_outlet: false })] },
    { drafted: 1, filed: 0, dropped: 2, error: false, verdicts: null },
    { drafted: 0, filed: 0, dropped: 0, error: true, verdicts: null },
  ]);
  assert.deepEqual(s, { episodes: 3, drafted: 3, filed: 2, dropped: 2, reviewed: 2, errors: 1, pass: 0.5,
    grounded: 1, faithful: 1, entities: 1, target: 1, no_outlet: 0.5 });
  assert.equal(scoreReviews([]).pass, 0);
});

const prompt = { version: 'v1', body: 'review test' };
const argsRun = (output: object): RunClaude => async () => ({ output, meta: meta() });
// Answers for every key the schema allows, failing no_outlet on c2; `only` narrows the answer to break it.
const reviewRun = (only?: string[]): RunClaude => async (req) => {
  const keys: string[] = (req.schema as any).properties.reviews.items.properties.key.enum;
  return { output: { reviews: keys.filter((k) => !only || only.includes(k)).map((k) => verdict(k, { no_outlet: k !== 'c2' })) }, meta: meta(0.02) };
};

test('reviewOnce reviews each filed arguments call once per review version', () => withSchema('review_once', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: argsRun(GOOD_DRAFT) });
  const first = await reviewOnce(db, { run: reviewRun(), prompt });
  assert.equal(first.calls, 1);
  assert.deepEqual([first.scores.drafted, first.scores.filed, first.scores.reviewed, first.scores.pass, first.scores.no_outlet], [3, 2, 2, 0.5, 0.5]);
  assert.equal((await reviewOnce(db, { run: reviewRun(), prompt })).calls, 0, 'already reviewed');
  const rows = (await db.query(`select step, subject_kind, prompt_version, jsonb_array_length(output->'reviews') as n from llm_calls where step = 'review'`)).rows;
  assert.deepEqual(rows, [{ step: 'review', subject_kind: 'call', prompt_version: 'v1', n: 2 }]);
  assert.equal((await db.query(`select 1 from claims where status = 'live'`)).rowCount, 2, 'review edits nothing');
}));

test('reviewOnce skips calls that filed nothing and stores a mismatched answer as an error', () => withSchema('review_skip', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: argsRun({ claims: [draftClaim('c1', 'cg:solana', 2, 'SOL crashed', null)], links: [] }) });
  assert.equal((await reviewOnce(db, { run: reviewRun(), prompt })).calls, 0, 'nothing filed, nothing to review');
  await pipelineOnce(db, { run: argsRun(GOOD_DRAFT), version: 'v2', prompt: { version: 'v2', body: 'test' } });
  const r = await reviewOnce(db, { run: reviewRun(['c1']), prompt });
  assert.deepEqual([r.calls, r.errors, r.scores.reviewed], [1, 1, 0]);
  assert.match((await db.query(`select error from llm_calls where step = 'review'`)).rows[0].error, /^store failed: reviews do not match claims/);
}));
