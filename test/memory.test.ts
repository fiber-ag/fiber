import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RunClaude } from '../src/llm.ts';
import { writeSet } from '../src/pipeline/evals.ts';
import { argumentsMessage } from '../src/pipeline/arguments.ts';
import { buildArticleEpisodes } from '../src/pipeline/episodes.ts';
import { addLesson, assembleContext, consolidateLessons, contextBlock, contextTrace, isIneffective, lessonAgent, listLessons, mineLessons, parseScope, scoreLessons, setLessonStatus, X_LESSON_AGENT } from '../src/pipeline/memory.ts';
import { reviewOnce } from '../src/pipeline/review.ts';
import { loadEpisodeInput, pipelineOnce } from '../src/pipeline/run.ts';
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
  const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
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
  // A newer review prompt reviewing the same call does not mine the same claim again.
  await db.query(`insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input, output)
    select 'review', 'call', subject_id, 'v9', model, input, output from llm_calls where step = 'review'`);
  assert.deepEqual(await mineLessons(db, { dir }), { created: 0, skipped: 0 }, 'one lesson per claim, whatever the review version');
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

const VIDEO_SESSION = '00000000-0000-0000-0000-0000000000f1';
const VIDEO_SQL = `
  insert into sources (id, kind, url, tier) values ('yt', 'stream', 'https://youtube.com/@solana', 2);
  insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana');
  insert into entity_aliases (entity_id, alias, mode) values ('cg:solana', 'Solana', 'word_ci');
  insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values
    ('${VIDEO_SESSION}', 'yt', 'yt1', '2026-12-01T10:00:00Z', 'stopped', 'youtube-captions:manual');
  insert into videos (video_id, source_id, title, status, duration_s, session_id) values
    ('yt1', 'yt', 'Solana Talk', 'fetched', 600, '${VIDEO_SESSION}');
  insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
    ('${VIDEO_SESSION}', 1, 0, 10, 'Solana will hit 100k TPS.', 'S1'),
    ('${VIDEO_SESSION}', 2, 200, 210, 'Solana fees stay low.', 'S2');
`;

const videoRun: RunClaude = async (req) => {
  const props = (req.schema as any).properties;
  if (props.labels) return { output: { labels: [...req.user.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ ord: Number(m[1]), noise: 'conversation' })) }, meta: meta(0.001) };
  if (props.speakers) return { output: { speakers: [] }, meta: meta(0.001) };
  // The first turn of the window itself: a later window also shows the turn before it, above "Turns:".
  const m = /^\[(\d+)\] (?:\([^)]+\) )?(.+)$/m.exec(req.user.slice(req.user.indexOf('Turns:')))!;
  const quote = m[2].replace(/\.$/, '');
  return {
    output: {
      claims: [{
        key: 'c1', statement: quote, stance: null, certainty: 'likely', condition: null, target: null, prediction: null, kind: 'opinion',
        about: ['cg:solana'], evidence: [{ span: Number(m[1]), quote, attribution: 'primary', speaker: { entity_id: null, name: null, role: null } }],
      }],
      links: [],
    },
    meta: meta(0.01),
  };
};

const videoReviewFail: RunClaude = async (req) => {
  const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
  return {
    output: {
      reviews: keys.map((key) => ({
        key, grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true,
        speaker: false, kind: true, note: 'Speaker should be named.',
      })),
    },
    meta: meta(0.02),
  };
};

test('mineLessons skips frozen video eval windows while mining non-frozen windows', () => withSchema('memory_skip_video', async (db) => {
  await db.query(VIDEO_SQL);
  await pipelineOnce(db, { run: videoRun, streams: 'only' });
  const ep = await episodeId(db);
  const windows = (await db.query(`select subject_id from llm_calls where step = 'arguments' and subject_kind = 'window' order by subject_id`)).rows.map((r) => r.subject_id);
  assert.deepEqual(windows, [`${ep}:0`, `${ep}:1`]);
  const dir = await setDir();
  await writeSet('arguments-video', { stage: 'arguments-video', created_at: '', examples: [{ key: `w${ep}:0` }] as any }, dir);

  const r = await reviewOnce(db, { subjects: 'window', run: videoReviewFail, dir });
  assert.equal(r.lessons, 1, 'only the non-frozen window produces a lesson');
  assert.deepEqual((await listLessons(db)).map((l) => l.body), ['On "Solana fees stay low": Speaker should be named.']);
  assert.deepEqual(await mineLessons(db, { dir }), { created: 0, skipped: 1 });

  // A broken arguments-video.json still throws rather than silently mining frozen windows.
  const broken = await setDir();
  await writeFile(new URL('arguments-video.json', broken), '{ bad json');
  await assert.rejects(mineLessons(db, { dir: broken }), SyntaxError);

  // Without arguments-video.json, the previously skipped window can be mined.
  assert.deepEqual(await mineLessons(db, { dir: await setDir() }), { created: 1, skipped: 0 });
}));

test('lessons from video reviews stay with the video arguments agent', () => withSchema('memory_video_agent', async (db) => {
  await db.query(VIDEO_SQL);
  await pipelineOnce(db, { run: videoRun, streams: 'only' });
  const ep = await episodeId(db);
  const r = await reviewOnce(db, { subjects: 'window', run: videoReviewFail, dir: await setDir() });
  assert.equal(r.lessons, 2);
  assert.deepEqual([...new Set((await listLessons(db)).map((l) => l.agent_id))], ['arguments-video']);
  // A later article about the same entity sees none of them.
  const article = {
    episode: { id: '999', source_id: 'yt', kind: 'article' as const, title: 'Later', url: 'u', published_at: new Date('2027-01-01T00:00:00Z') },
    spans: [], candidates: [{ id: 'cg:solana' as const, name: 'Solana', type: 'asset' as const }],
  };
  assert.deepEqual((await assembleContext(db, article as any)).lessons, []);
  // A new window of the same video is argued with them.
  const seen: string[] = [];
  const capture: RunClaude = async (req) => {
    seen.push(req.user);
    return videoRun(req);
  };
  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ('${VIDEO_SESSION}', 3, 400, 410, 'Solana is fast.', 'S1')`);
  await pipelineOnce(db, { run: capture, streams: 'only' });
  assert.ok(seen.some((u) => u.includes('Speaker should be named.')), 'the video window context carries the video lessons');
  assert.ok(ep);
}));

// A second article from the same source two days later, mentioning the same entities.
const SECOND_ITEM = `insert into items (id, source_id, url, title, body, published_at, triage) values
  ('a2', 's-rss', 'https://example.com/a2', 'Markets later', E'Powell hinted at another rate cut. ' || repeat('Bond traders repriced the forward curve after the remarks. ', 3) || E'\n\nSOL rallied again. ' || repeat('Spot desks saw steady institutional flows throughout the morning. ', 3), '2026-12-03T10:00:00Z', 'in')`;

// B files one claim of its own, so A's context can be checked for look-ahead.
const B_DRAFT = { claims: [{ ...GOOD_DRAFT.claims[1], key: 'b1', statement: 'b1', evidence: [{ ...GOOD_DRAFT.claims[1].evidence[0], quote: 'SOL rallied again' }] }], links: [] };
const twoRun: RunClaude = async (req) => ({ output: req.user.includes('Title: Markets later') ? B_DRAFT : GOOD_DRAFT, meta: meta() });

async function twoEpisodes(db: any): Promise<{ A: string; B: string }> {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: argsRun, streams: false, context: false });
  await db.query(SECOND_ITEM);
  await pipelineOnce(db, { run: twoRun, streams: false, context: false });
  const ids = (await db.query(`select e.id::text from episodes e join episode_items ei on ei.episode_id = e.id order by ei.item_id`)).rows.map((r: any) => r.id);
  const [A, B] = ids;
  // A lesson mined from a review of B: about the future, as far as A is concerned.
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'mined from B', origin: 'review', example: { key: 'b1', episode_id: B } });
  await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'global one' });
  await addLesson(db, { agent: 'arguments', scope: parseScope(`episode:${A}`), body: 'about A only' });
  const retired = await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'retired one' });
  await setLessonStatus(db, retired, 'retired', 'wrong');
  await addLesson(db, { agent: 'noise', scope: parseScope('global'), body: 'another agent' });
  for (let i = 0; i < 13; i++) await addLesson(db, { agent: 'arguments', scope: parseScope('entity:t:rates'), body: `rates ${i}` });
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'solana one' });
  return { A, B };
}

test('context for a later episode lists earlier claims, speakers, aliases and capped scoped lessons', () => withSchema('memory_ctx', async (db) => {
  const { A, B } = await twoEpisodes(db);
  const ctx = await assembleContext(db, await loadEpisodeInput(db, B));
  assert.deepEqual(ctx.claims.map((c) => c.statement).sort(), ['c1', 'c2']);
  assert.deepEqual(ctx.speakers.map((s) => [s.id, s.claims]), [['p:powell', 1]]);
  assert.deepEqual(ctx.aliases.find((a) => a.id === 'cg:solana')!.aliases, ['SOL']);
  assert.ok(!ctx.aliases.some((a) => a.id === 'p:powell'), 'an alias equal to the name adds nothing');
  assert.equal(ctx.lessons.length, 12);
  assert.equal(ctx.lessons[0].body, 'solana one', 'newest entity lesson first');
  assert.equal(ctx.lessons.at(-1)!.scope, 'entity:t:rates', 'entity lessons fill the cap before global');
  for (const body of ['about A only', 'retired one', 'another agent', 'global one']) assert.ok(!ctx.lessons.some((l) => l.body === body), body);
  const block = contextBlock(ctx);
  assert.match(block, /^Context from earlier work\. It is not evidence/);
  assert.match(block, /- p:powell \| Powell \(1 claim\)/);
  assert.match(block, /- cg:solana: SOL/);
  assert.match(block, /- \[2026-12-01\] cg:solana · no target · c2/);
  assert.match(block, /- \(entity:cg:solana\) solana one/);
  assert.deepEqual(contextTrace(ctx).speakers, ['p:powell']);
  assert.ok(A);
}));

test('context never shows an episode its own claims or later ones', () => withSchema('memory_leak', async (db) => {
  const { A, B } = await twoEpisodes(db);
  assert.equal((await db.query(`select 1 from claims where statement = 'b1' and status = 'live'`)).rowCount, 1, 'B filed a later claim');
  await db.query(`update memories set status = 'retired', reason = 'room under the cap' where body like 'rates %'`);
  const ctx = await assembleContext(db, await loadEpisodeInput(db, A));
  assert.deepEqual(ctx.claims, []);
  assert.deepEqual(ctx.speakers, []);
  assert.ok(!ctx.lessons.some((l) => l.body === 'mined from B'), 'a lesson mined from a later episode stays out');
  const ctxB = await assembleContext(db, await loadEpisodeInput(db, B));
  assert.ok(ctxB.lessons.some((l) => l.body === 'mined from B'), 'its own episode\'s mined lesson is shown on a re-run');
  assert.equal(ctx.lessons[0].scope, `episode:${A}`, 'its own episode lesson ranks first');
  assert.equal(contextBlock({ speakers: [], aliases: [], claims: [], lessons: [] }), '');
}));

test('a call with context renders the block and records what went in; without context the message is unchanged', () => withSchema('memory_call', async (db) => {
  const { B } = await twoEpisodes(db);
  const input = await loadEpisodeInput(db, B);
  assert.equal(argumentsMessage({ ...input, context: { speakers: [], aliases: [], claims: [], lessons: [] } }), argumentsMessage(input));
  await pipelineOnce(db, { run: argsRun, version: 'v9-test', prompt: { version: 'v9-test', body: 't' }, streams: false, context: true });
  const row = (await db.query(`select input, context from llm_calls where step = 'arguments' and subject_id = $1 and prompt_version = 'v9-test'`, [B])).rows[0];
  assert.match(row.input, /\n\nContext from earlier work\. It is not evidence/);
  assert.equal(row.context.claims.length, 2);
  assert.equal(row.context.lessons.length, 12);
  const off = (await db.query(`select context from llm_calls where step = 'arguments' and prompt_version = 'v6'`)).rows;
  assert.deepEqual(off.map((r) => r.context), [null, null], 'context off records nothing');
}));

test('lessonAgent isolates x-* prompts into arguments-x', () => {
  assert.equal(lessonAgent('arguments', 'x-v1'), X_LESSON_AGENT);
  assert.equal(lessonAgent('arguments', 'video-v1'), 'arguments-video');
  assert.equal(lessonAgent('arguments', 'v6'), 'arguments');
  assert.equal(lessonAgent('review', 'x-v1'), 'review');
});

// One production arguments call that had `lessons` in context, filing GOOD_DRAFT (c1 about t:rates, c2 and c3 about
// cg:solana), and a review of it failing `fail` (key -> criterion). Returns the call id.
async function reviewedCall(db: any, lessons: string[], fail: Record<string, string>, stale?: Record<string, string>): Promise<string> {
  const { rows: [a] } = await db.query(`insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input, output, context)
    values ('arguments', 'episode', '1', 'v6', 'test', '', $1, $2) returning id::text`, [GOOD_DRAFT, { lessons, claims: [], speakers: [] }]);
  const verdicts = (f: Record<string, string>) => ({ reviews: ['c1', 'c2', 'c3'].map((key) => ({
    key, grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true, ...(f[key] ? { [f[key]]: false } : {}), note: '' })) });
  for (const f of stale ? [stale, fail] : [fail]) {
    await db.query(`insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input, output) values ('review', 'call', $1, 'v6', 'test', '', $2)`, [a.id, verdicts(f)]);
  }
  return a.id;
}

test('scoreLessons counts reviewed calls that had a lesson and those that still made its mistake', () => withSchema('memory_score', async (db) => {
  const target = { key: 'c9', failed: ['target'] };
  const sol = await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'sol target', origin: 'review', example: target });
  const rates = await addLesson(db, { agent: 'arguments', scope: parseScope('entity:t:rates'), body: 'rates target', origin: 'review', example: { ...target, key: 'c8' } });
  const human = await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'any mistake' });
  const unseen = await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'never shown' });
  // c2 (about cg:solana) fails target; c1 (about t:rates) passes. The newest review wins over a stale one.
  await reviewedCall(db, [sol, rates, human], { c2: 'target' }, { c1: 'target' });
  await reviewedCall(db, [sol, human], { c3: 'grounded' });
  await reviewedCall(db, [sol], { c2: 'target' });
  await db.query(`insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input, output, context)
    values ('arguments', 'episode', '2', 'v6', 'test', '', '{}', $1)`, [{ lessons: [sol, rates], claims: [], speakers: [] }]);

  assert.equal(await scoreLessons(db), 3);
  const record = async () => Object.fromEntries((await listLessons(db)).map((l) => [l.body, [l.repeated, l.shown]]));
  const want = { 'sol target': [2, 3], 'rates target': [0, 1], 'any mistake': [2, 2], 'never shown': [0, 0] };
  assert.deepEqual(await record(), want, 'an unreviewed call counts for nothing; a grounded fail is not a target lesson repeating');
  assert.equal(await scoreLessons(db), 3);
  assert.deepEqual(await record(), want, 'idempotent');
  assert.deepEqual((await listLessons(db)).filter(isIneffective).map((l) => l.body), ['sol target']);
  await db.query(`insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input, output) values ('review', 'call', (select id::text from llm_calls where subject_id = '2'), 'v6', 'test', '', '{}')`);
  assert.equal(await scoreLessons(db), 3, 'an unreadable review is skipped, not fatal');
  assert.ok(unseen);
}));

test('an ineffective lesson sinks below the rest of its scope; otherwise the newest lead', () => withSchema('memory_rank', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: argsRun, streams: false, context: false });
  const input = await loadEpisodeInput(db, await episodeId(db));
  const working = await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'working' });
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'new' });
  const failing = await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'failing' });
  await db.query(`update memories set shown = 600, repeated = case id when $1 then 300 else 3 end where id in ($1, $2)`, [failing, working]);
  assert.deepEqual((await assembleContext(db, input)).lessons.map((l) => l.body), ['new', 'working', 'failing'], 'a well-proven lesson does not jump a newer one');
}));

test('similar lessons from other scopes fill the room left, never from the future, and are embedded once', () => withSchema('memory_similar', async (db) => {
  const { A, B } = await twoEpisodes(db);
  await db.query(`update memories set status = 'retired', reason = 'room under the cap' where body like 'rates %'`);
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:other'), body: 'Powell speaks carefully' });
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:other'), body: 'unrelated text' });
  await addLesson(db, { agent: 'arguments', scope: parseScope(`episode:${B}`), body: 'Powell in another article' });
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:other'), body: 'Powell future', origin: 'review', example: { key: 'b9', episode_id: B } });
  const embedded: string[] = [];
  const fakeEmbed = async (texts: string[]) => texts.map((t) => {
    embedded.push(t);
    return new Float32Array(t.includes('Powell') ? [1, 0] : [0, 1]);
  });
  const input = await loadEpisodeInput(db, A);
  const off = await assembleContext(db, input);
  assert.ok(!off.lessons.some((l) => l.scope.startsWith('similar')), 'off by default');
  const on = await assembleContext(db, input, 'arguments', { semantic: true, embedFn: fakeEmbed });
  assert.deepEqual(on.lessons.filter((l) => l.scope.startsWith('similar')).map((l) => [l.scope, l.body]), [['similar 1.00, entity:cg:other', 'Powell speaks carefully']]);
  assert.equal(on.lessons.length, off.lessons.length + 1, 'scoped lessons stay, in front');
  assert.match(contextBlock(on), /- \(similar 1\.00, entity:cg:other\) Powell speaks carefully/);
  const lessonTexts = embedded.length - 1;
  assert.equal((await db.query(`select count(*)::int as n from lesson_embeddings`)).rows[0].n, lessonTexts);
  const again = await assembleContext(db, input, 'arguments', { semantic: true, embedFn: fakeEmbed });
  assert.equal(embedded.length, lessonTexts + 2, 'the second call embeds only its input');
  assert.deepEqual(again.lessons, on.lessons, 'stored vectors decode to the same scores');
  await db.query(`update memories set shown = 3, repeated = 2 where body = 'Powell speaks carefully'`);
  assert.ok(!(await assembleContext(db, input, 'arguments', { semantic: true, embedFn: fakeEmbed })).lessons.some((l) => l.scope.startsWith('similar')), 'an ineffective lesson is not recalled as similar');
}));

test('consolidation drafts without changing anything, then files that draft and retires the sources', () => withSchema('memory_consolidate', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: argsRun, streams: false, context: false });
  const ep = await episodeId(db);
  const mined = await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'On "c2": target is price', origin: 'review', example: { key: 'c2', failed: ['target'], episode_id: ep } });
  const human = await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'SOL means Solana' });
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:t:rates'), body: 'other entity' });
  let calls = 0;
  const run: RunClaude = async (req) => {
    calls++;
    assert.match(req.user, /Entity: cg:solana\nLessons:\n- On "c2": target is price\n- SOL means Solana$/);
    return { output: { body: ' Target price; SOL is Solana. ' }, meta: meta() };
  };
  await assert.rejects(consolidateLessons(db, { agent: 'arguments', entity: 'cg:solana', apply: true, run }), /no draft/);
  const draft = await consolidateLessons(db, { agent: 'arguments', entity: 'cg:solana', run });
  assert.deepEqual([draft.sources, draft.draft, draft.applied], [[mined, human], 'Target price; SOL is Solana.', null]);
  assert.equal((await listLessons(db, { status: 'active' })).length, 3, 'a draft changes nothing');
  const done = await consolidateLessons(db, { agent: 'arguments', entity: 'cg:solana', apply: true, run });
  assert.equal(calls, 1, 'apply files the stored draft');
  const all = await listLessons(db);
  const made = all.find((l) => l.id === done.applied)!;
  assert.deepEqual([made.origin, made.scope_id, made.body, made.example], ['consolidated', 'cg:solana', 'Target price; SOL is Solana.', { sources: [mined, human], failed: null, episode_id: ep }]);
  assert.deepEqual(all.filter((l) => l.status === 'retired').map((l) => [l.id, l.reason]), [[human, `consolidated into ${done.applied}`], [mined, `consolidated into ${done.applied}`]]);
  await assert.rejects(consolidateLessons(db, { agent: 'arguments', entity: 'cg:solana', run }), /needs 2 or more/);
  await assert.rejects(consolidateLessons(db, { agent: 'arguments', entity: 'new:n1', run }), /placeholder/);
  const ctx = await assembleContext(db, await loadEpisodeInput(db, ep));
  assert.ok(ctx.lessons.some((l) => l.id === done.applied), 'its own source episode sees it');
}));

test('a consolidated lesson stays out of input published before its newest source episode', () => withSchema('memory_consolidate_leak', async (db) => {
  const { A, B } = await twoEpisodes(db);
  await db.query(`update memories set status = 'retired', reason = 'room under the cap' where body like 'rates %'`);
  await addLesson(db, { agent: 'arguments', scope: parseScope('entity:cg:solana'), body: 'from A', origin: 'review', example: { key: 'a9', failed: ['target'], episode_id: A } });
  const run: RunClaude = async () => ({ output: { body: 'merged' }, meta: meta() });
  await consolidateLessons(db, { agent: 'arguments', entity: 'cg:solana', run });
  const { applied } = await consolidateLessons(db, { agent: 'arguments', entity: 'cg:solana', apply: true, run });
  assert.ok(!(await assembleContext(db, await loadEpisodeInput(db, A))).lessons.some((l) => l.id === applied), 'A came before B, a source');
  assert.ok((await assembleContext(db, await loadEpisodeInput(db, B))).lessons.some((l) => l.id === applied));
}));
