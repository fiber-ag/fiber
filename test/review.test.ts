import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntityId } from '../src/claim.ts';
import type { EpisodeInput } from '../src/pipeline/arguments.ts';
import { ARTICLE_SQL, GOOD_DRAFT, draftClaim, meta, withSchema } from './schema.ts';
import type { RunClaude } from '../src/llm.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { criteriaFor, parseReview, reviewAgent, reviewMessage, reviewOnce, reviewSchema, scoreReviews, type ReviewInput, type Verdict } from '../src/pipeline/review.ts';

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
  assert.ok(msg.includes('certainty: certain; condition: none'), 'the judge sees the certainty it scores');
  assert.ok(msg.includes('[1] "Powell said a rate cut is coming in March" — Powell, reported'));
  assert.deepEqual((reviewSchema(fixture) as any).properties.reviews.items.properties.key, { type: 'string', pattern: '^c\\d+$' });
  assert.deepEqual(reviewSchema(fixture), reviewSchema({ ...fixture, claims: [...fixture.claims, { ...fixture.claims[0], key: 'c2' }] }), 'reviewSchema is invariant across episodes so the cached prefix is shared');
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
// Answers for every key in the review message, failing no_outlet on c2; `only` narrows the answer to break it.
const reviewRun = (only?: string[]): RunClaude => async (req) => {
  const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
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

test('criteriaFor gates new criteria by version', () => {
  assert.deepEqual(criteriaFor('v1'), ['grounded', 'faithful', 'entities', 'target', 'no_outlet']);
  assert.ok(!criteriaFor('v2').includes('speaker' as any) && !criteriaFor('v2').includes('kind' as any));
  assert.ok(criteriaFor('v2').includes('prediction'));
  assert.ok(criteriaFor('v3').includes('speaker') && criteriaFor('v3').includes('kind'));
  assert.ok(!criteriaFor('v3').includes('certainty') && criteriaFor('v4').includes('certainty'));
  assert.ok(!criteriaFor('v5').includes('stance') && criteriaFor('v6').includes('stance') && criteriaFor('v7').includes('stance'));
});

test('claim_reviews picks the newest review and the claim\'s own key', () => withSchema('claim_reviews', async (db) => {
  const all = { grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true, note: '' };
  await db.query(`
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (7, 'arguments', 'video-v1', 't', '', 'window', '1:0');
    insert into claims (id, statement, stance, certainty, first_said_at, call_id, draft_key) values (1, 'a', null, 'likely', now(), 7, 'c1'), (2, 'b', null, 'likely', now(), 7, 'c2'), (3, 'c', null, 'likely', now(), 7, 'c3');`);
  const review = (id: number, version: string, reviews: object[], error: string | null = null) => db.query(
    `insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id, output, error) values ($1, 'review', $2, 't', '', 'call', '7', $3, $4)`,
    [id, version, JSON.stringify({ reviews }), error]);
  await review(10, 'v2', [{ key: 'c1', ...all }, { key: 'c2', ...all }]);
  await review(11, 'v3', [{ key: 'c1', ...all, speaker: true, kind: true }, { key: 'c2', ...all, speaker: false, kind: true }]);
  await review(12, 'v3', [{ key: 'c1', ...all, grounded: false }], 'boom');
  const rows = (await db.query(`select claim_id::int, review_version, passed from claim_reviews order by claim_id`)).rows;
  assert.deepEqual(rows, [
    { claim_id: 1, review_version: 'v3', passed: true },
    { claim_id: 2, review_version: 'v3', passed: false },
  ], 'c3 has no verdict, so no row; the errored call is ignored');
}));

test('reviewOnce reviews video window calls', () => withSchema('review_windows', async (db) => {
  const VIDEO = '00000000-0000-0000-0000-0000000000c1';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('p:greg-osuri', 'person', 'Greg Osuri');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values ('${VIDEO}', 'bb', 'yt1', '2024-09-01T10:00:00Z', 'stopped', 'youtube-captions:en');
    insert into videos (video_id, source_id, title, status, session_id, speaker_id) values ('yt1', 'bb', 'Greg Osuri: Keynote', 'fetched', '${VIDEO}', 'p:greg-osuri');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ('${VIDEO}', 1, 0, 5, 'Bitcoin will be worth more next year.', null);`);
  const argue: RunClaude = async (req) => {
    const props = (req.schema as any).properties;
    if (props.labels) return { output: { labels: [...req.user.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ ord: Number(m[1]), noise: 'conversation' })) }, meta: meta() };
    if (props.speakers) return { output: { speakers: [] }, meta: meta() };
    return { output: { claims: [{ ...draftClaim('c1', 'cg:bitcoin', 0, 'Bitcoin', null), kind: 'opinion' }], links: [] }, meta: meta() };
  };
  await pipelineOnce(db, { run: argue, streams: 'only' });
  const messages: string[] = [];
  const run: RunClaude = async (req) => {
    messages.push(req.user);
    const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
    return { output: { reviews: keys.map((k) => ({ ...verdict(k), prediction: true, speaker: true, kind: true })) }, meta: meta(0.02) };
  };
  assert.equal((await reviewOnce(db, { run })).calls, 0, 'article mode ignores windows');
  const r = await reviewOnce(db, { run, subjects: 'window' });
  assert.deepEqual([r.reviewed, r.calls, r.errors], [1, 1, 0]);
  assert.ok(messages[0].includes('Likely speaker (from title): Greg Osuri [p:greg-osuri]'));
  assert.deepEqual((await db.query(`select subject_kind, prompt_version from llm_calls where step = 'review'`)).rows, [{ subject_kind: 'call', prompt_version: 'v7' }]);
  assert.equal((await reviewOnce(db, { run, subjects: 'window' })).calls, 0, 'already reviewed');
  assert.equal((await db.query(`select passed from claim_reviews`)).rows[0].passed, true);
}));

test('reviewOnce skips a window that cannot be loaded and reviews the next one', () => withSchema('review_bad_window', async (db) => {
  const VIDEO = '00000000-0000-0000-0000-0000000000c1';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values ('${VIDEO}', 'bb', 'yt1', '2024-09-01T10:00:00Z', 'stopped', 'youtube-captions:en');
    insert into videos (video_id, source_id, title, status, session_id) values ('yt1', 'bb', 'Talk', 'fetched', '${VIDEO}');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${VIDEO}', 1, 0, 5, 'Bitcoin will be worth more next year.', 'A'),
      ('${VIDEO}', 2, 200, 205, 'Bitcoin will double again.', 'B');`);
  const argue: RunClaude = async (req) => {
    const props = (req.schema as any).properties;
    if (props.labels) return { output: { labels: [...req.user.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ ord: Number(m[1]), noise: 'conversation' })) }, meta: meta() };
    if (props.speakers) return { output: { speakers: [] }, meta: meta() };
    const ord = Number(/^\[(\d+)\]/m.exec(req.user.slice(req.user.indexOf('Turns:')))![1]);
    return { output: { claims: [{ ...draftClaim('c1', 'cg:bitcoin', ord, 'Bitcoin', null), kind: 'opinion' }], links: [] }, meta: meta() };
  };
  await pipelineOnce(db, { run: argue, streams: 'only' });
  // The newest window (selected first) loses all its turns to noise after it was argued.
  await db.query(`update spans set noise = 'promo' where floor(t0 / 180) = 1`);
  const run: RunClaude = async (req) => {
    const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
    return { output: { reviews: keys.map((k) => ({ ...verdict(k), prediction: true, speaker: true, kind: true })) }, meta: meta(0.02) };
  };
  const r = await reviewOnce(db, { run, subjects: 'window', limit: 1 });
  assert.deepEqual([r.errors, r.calls], [1, 0], 'the broken window is an error, not a crash');
  const second = await reviewOnce(db, { run, subjects: 'window', limit: 1 });
  assert.deepEqual([second.errors, second.calls, second.reviewed], [1, 0, 0]);
  assert.equal((await reviewOnce(db, { run, subjects: 'window', limit: 1 })).errors, 1);
  const last = await reviewOnce(db, { run, subjects: 'window', limit: 1 });
  assert.deepEqual([last.errors, last.calls, last.reviewed], [0, 1, 1], 'after MAX_ATTEMPTS the broken window stops crowding the limit');
}));

test('review v4 grounds an article speaker named only in the title, as the speaker rule allows', async () => {
  const body = (await reviewAgent('v4')).prompt.body;
  const grounded = body.split('\n').find((l) => l.startsWith('- grounded:'))!;
  assert.ok(grounded.includes('In an article, the speaker\'s identity may come from the title (span 0) when it names them as saying, announcing or planning it'));
  assert.ok(body.includes('In an article, a speaker the title (span 0) or the cited span names as saying, announcing or planning it is supported'));
});

test('reviewOnce with predictionsOnly skips non-prediction calls', () => withSchema('review_pred_only', async (db) => {
  const VIDEO = '00000000-0000-0000-0000-0000000000d1';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values ('${VIDEO}', 'bb', 'yt2', '2024-09-01T10:00:00Z', 'stopped', 'youtube-captions:en');
    insert into videos (video_id, source_id, title, status, session_id) values ('yt2', 'bb', 'Talk', 'fetched', '${VIDEO}');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${VIDEO}', 1, 0, 5, 'Bitcoin is volatile.', 'A');`);
  const argue: RunClaude = async () => ({
    output: { claims: [{ ...draftClaim('c1', 'cg:bitcoin', 0, 'Bitcoin', null), kind: 'opinion' }], links: [] },
    meta: meta(),
  });
  await pipelineOnce(db, { run: argue, streams: 'only' });
  const run: RunClaude = async (req) => {
    const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
    return { output: { reviews: keys.map((k) => ({ ...verdict(k), prediction: true, speaker: true, kind: true })) }, meta: meta(0.02) };
  };
  assert.equal((await reviewOnce(db, { run, subjects: 'window', predictionsOnly: true })).calls, 0, 'opinion-only call skipped');
  await db.query(`update claims set kind = 'prediction', prediction = '{"type":"event","resolves_if":"Bitcoin doubles"}'::jsonb`);
  assert.equal((await reviewOnce(db, { run, subjects: 'window', predictionsOnly: true })).calls, 1, 'prediction call reviewed');
}));

test('reviewOnce predictionsOnly and nonPredictionsOnly partition calls disjointly', () => withSchema('review_disjoint', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s1', 'rss', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 's1', 'https://a.example/1', 'Pred', '${'Bitcoin will hit 100k. '.repeat(20)}', now(), 'in'),
      ('i2', 's1', 'https://a.example/2', 'Fact', '${'Bitcoin is volatile. '.repeat(20)}', now(), 'in');`);
  let n = 0;
  const argue: RunClaude = async () => {
    n++;
    if (n === 1) {
      return {
        output: { claims: [{ ...draftClaim('c1', 'cg:bitcoin', 1, 'Bitcoin will hit 100k.', null), certainty: 'likely', kind: 'prediction', prediction: { type: 'event', resolves_if: 'Bitcoin hits 100k', threshold: null, target_time: '2027-01-01' } }], links: [] },
        meta: meta(),
      };
    }
    return {
      output: { claims: [{ ...draftClaim('c2', 'cg:bitcoin', 1, 'Bitcoin is volatile.', null), kind: 'opinion' }], links: [] },
      meta: meta(),
    };
  };
  await pipelineOnce(db, { run: argue, streams: false });
  const reviewedKeys: string[] = [];
  const run: RunClaude = async (req) => {
    const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
    reviewedKeys.push(...keys);
    return { output: { reviews: keys.map((k) => ({ ...verdict(k), prediction: true, speaker: true, kind: true, certainty: true, stance: true })) }, meta: meta(0.02) };
  };
  await assert.rejects(() => reviewOnce(db, { run, predictionsOnly: true, nonPredictionsOnly: true }), /mutually exclusive/);
  assert.equal((await reviewOnce(db, { run, predictionsOnly: true })).calls, 1);
  assert.deepEqual(reviewedKeys, ['c1'], 'predictionsOnly reviews only the prediction call');
  reviewedKeys.length = 0;
  assert.equal((await reviewOnce(db, { run, nonPredictionsOnly: true })).calls, 1);
  assert.deepEqual(reviewedKeys, ['c2'], 'nonPredictionsOnly reviews only the non-prediction call');
}));
