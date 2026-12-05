import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntityId } from '../src/claim.ts';
import type { EpisodeInput } from '../src/pipeline/arguments.ts';
import { parseReview, reviewAgent, reviewMessage, reviewSchema, scoreReviews, type ReviewInput, type Verdict } from '../src/pipeline/review.ts';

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
    key: 'c1', statement: 'Powell says the Fed will cut rates in March 2027', stance: 'neutral', certainty: 'certain', condition: null, target: 'rates', prediction: null,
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
