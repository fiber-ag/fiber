import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { EntityId } from '../src/claim.ts';
import type { RunClaude } from '../src/llm.ts';
import type { ArgumentsDraft, EpisodeInput } from '../src/pipeline/arguments.ts';
import { evalArguments, evalReview, readSet, seedArgumentsSet, STAGE_EVALS, writeSet, type ArgumentsExample, type Label } from '../src/pipeline/evals.ts';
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
  assert.deepEqual(runs, [1, 2].map(() => ({ stage: 'arguments', prompt_version: 'v1', judge_version: 'v4', n: 1 })));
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
  assert.deepEqual(ex.reference, { ...GOOD_DRAFT, new_entities: [] });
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

const VIDEO_1 = '00000000-0000-0000-0000-0000000000e1';
const VIDEO_2 = '00000000-0000-0000-0000-0000000000e2';
const VIDEO_SQL = `
  insert into sources (id, kind, url, tier) values ('yt', 'stream', 'https://youtube.com/@solana', 2);
  insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana'), ('p:greg', 'person', 'Greg Osuri');
  insert into entity_aliases (entity_id, alias, mode) values ('cg:solana', 'Solana', 'word_ci');
  insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values
    ('${VIDEO_1}', 'yt', 'yt1', '2024-09-01T10:00:00Z', 'stopped', 'youtube-captions:manual'),
    ('${VIDEO_2}', 'yt', 'yt2', '2024-09-02T10:00:00Z', 'stopped', 'youtube-captions:auto');
  insert into videos (video_id, source_id, title, status, duration_s, session_id, speaker_id) values
    ('yt1', 'yt', 'Talk One - Greg Osuri (Akash)', 'fetched', 600, '${VIDEO_1}', 'p:greg'),
    ('yt2', 'yt', 'Talk Two', 'fetched', 300, '${VIDEO_2}', null);
  insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
    ('${VIDEO_1}', 1, 0, 10, 'Solana will process 100k TPS.', null),
    ('${VIDEO_1}', 2, 200, 210, 'Solana fees stay low.', null),
    ('${VIDEO_2}', 1, 0, 10, 'Solana adoption is growing.', null);
`;

const videoPipelineRun: RunClaude = async (req) => {
  const props = (req.schema as any).properties;
  if (props.labels) return { output: { labels: [...req.user.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ ord: Number(m[1]), noise: 'conversation' })) }, meta: meta(0.001) };
  if (props.speakers) return { output: { speakers: [] }, meta: meta(0.001) };
  const m = /^\[(\d+)\] (.+)$/m.exec(req.user)!;
  const ord = Number(m[1]);
  const quote = m[2].replace(/\.$/, '');
  const who = req.user.includes('[p:greg]') ? 'p:greg' : null;
  return {
    output: {
      claims: [{
        key: 'c1', statement: quote, stance: null, certainty: 'likely', condition: null, target: null, prediction: null, kind: 'opinion',
        about: ['cg:solana'], evidence: [{ span: ord, quote, attribution: 'primary', speaker: { entity_id: who, name: null, role: null } }],
      }],
      links: [],
    },
    meta: meta(0.01),
  };
};

test('seedArgumentsSet for arguments-video freezes window examples', () => withSchema('evals_seed_video', async (db) => {
  await db.query(VIDEO_SQL);
  await pipelineOnce(db, { run: videoPipelineRun, streams: 'only' });
  const dir = pathToFileURL(await mkdtemp(join(tmpdir(), 'fiber-evals-video-')) + '/');
  const seenSchemas: string[][] = [];
  const v3Run: RunClaude = async (req) => {
    const itemProps = (req.schema as any).properties.reviews.items.properties;
    seenSchemas.push(Object.keys(itemProps));
    const keys: string[] = itemProps.key.enum;
    return {
      output: {
        reviews: keys.map((key) => ({
          key, grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true,
          speaker: req.user.includes('Greg Osuri'), kind: true, note: '',
        })),
      },
      meta: meta(0.02),
    };
  };

  const set = await seedArgumentsSet(db, { stage: 'arguments-video', run: v3Run, dir });
  assert.equal(set.stage, 'arguments-video');
  assert.equal(set.examples.length, 2, 'one window per video, even though yt1 has two windows');
  assert.equal(new Set(set.examples.map((e) => e.input.episode.id)).size, 2);
  assert.ok(seenSchemas.every((fields) => fields.includes('speaker') && fields.includes('kind')), 'seeded with v3 judge');
  for (const ex of set.examples) {
    assert.deepEqual(Object.keys(ex.labels), ['c1']);
    assert.equal(ex.labels.c1.by, 'model');
    assert.equal(ex.labels.c1.kind, true);
    assert.equal(ex.labels.c1.speaker, Boolean(ex.input.episode.title_speaker));
  }
  const disk = JSON.parse(await readFile(new URL('arguments-video.json', dir), 'utf8'));
  assert.equal(disk.stage, 'arguments-video');
  assert.equal(disk.examples.length, 2);

  // Keeps human edits and does not add a second window for a video already in the set.
  disk.examples[0].labels.c1 = { ...disk.examples[0].labels.c1, speaker: false, by: 'theo' };
  await writeFile(new URL('arguments-video.json', dir), JSON.stringify(disk));
  const again = await seedArgumentsSet(db, { stage: 'arguments-video', run: v3Run, dir, n: 10 });
  assert.equal(again.examples.length, 2);
  assert.deepEqual(pick(again.examples[0].labels.c1, 'speaker', 'by'), { speaker: false, by: 'theo' });
}));

test('evalArguments for arguments-video runs video-v3 and scores with v5', () => withSchema('evals_args_video', async (db) => {
  await db.query(VIDEO_SQL);
  await pipelineOnce(db, { run: videoPipelineRun, streams: 'only' });
  const dir = pathToFileURL(await mkdtemp(join(tmpdir(), 'fiber-evals-vrun-')) + '/');
  let sawKindInArgs = false;
  let sawSpeakerInJudge = false;
  const videoEvalRun: RunClaude = async (req) => {
    const props = (req.schema as any).properties;
    if (props.reviews) {
      const itemProps = props.reviews.items.properties;
      sawSpeakerInJudge = 'speaker' in itemProps && 'kind' in itemProps;
      const keys: string[] = itemProps.key.enum;
      return {
        output: {
          reviews: keys.map((key) => ({
            key, grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true,
            speaker: req.user.includes('Greg Osuri'), kind: true, note: '',
          })),
        },
        meta: meta(0.02),
      };
    }
    sawKindInArgs = 'kind' in props.claims.items.properties;
    return videoPipelineRun(req);
  };
  await seedArgumentsSet(db, { stage: 'arguments-video', run: videoEvalRun, dir });

  const first = await STAGE_EVALS['arguments-video'](db, { run: videoEvalRun, dir });
  assert.equal(first.stage, 'arguments-video');
  assert.equal(first.prompt_version, 'video-v3');
  assert.equal(first.judge_version, 'v5');
  assert.equal(first.n, 2);
  assert.equal(first.calls, 4, 'two arguments calls and two review calls');
  assert.ok(sawKindInArgs, 'video-v1 schema requires kind');
  assert.ok(sawSpeakerInJudge, 'v3 judge scores speaker and kind');
  assert.deepEqual(pick(first.scores, 'episodes', 'filed', 'reviewed', 'speaker', 'kind', 'pass'),
    { episodes: 2, filed: 2, reviewed: 2, speaker: 0.5, kind: 1, pass: 0.5 });

  const cached = await evalArguments(db, { stage: 'arguments-video', run: videoEvalRun, dir });
  assert.equal(cached.calls, 0);
  const runs = (await db.query(`select stage, prompt_version, judge_version, n from eval_runs order by id`)).rows;
  assert.deepEqual(runs, [
    { stage: 'arguments-video', prompt_version: 'video-v3', judge_version: 'v5', n: 2 },
    { stage: 'arguments-video', prompt_version: 'video-v3', judge_version: 'v5', n: 2 },
  ]);
}));

test('seedArgumentsSet and evalArguments support arguments-x stage with x-v1 prompt', () => withSchema('evals_arguments_x', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into entities (id, type, name) values
      ('p:ann', 'person', 'Ann Lee'),
      ('cg:solana', 'asset', 'Solana');
    insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle, likes) values
      ('x1', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'Solana will process most global stablecoin volume.', '2026-12-10T10:00:00Z', 'in', 'p:ann', 'ann', 120);
    insert into episodes (id, source_id, kind, url, title, published_at) values
      (1, 'x', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', '2026-12-10T10:00:00Z');
    insert into episode_items (episode_id, item_id) values (1, 'x1');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at, person_id, person_evidence, person_confidence, item_id) values
      (1, 1, 0, 'Solana will process most global stablecoin volume.', 15, 65, '2026-12-10T10:00:00Z', 'p:ann', 'x post author', 1, 'x1');
    insert into span_mentions (span_id, entity_id, alias) values (1, 'cg:solana', 'Solana');
  `);
  await db.query(
    `insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input, output) values
      ('arguments', 'episode', '1', 'x-v1', 'sonnet', 'x', $1::jsonb)`,
    [JSON.stringify({
    claims: [{
      key: 'c1',
      statement: 'Ann Lee says Solana will process most global stablecoin volume.',
      kind: 'opinion',
      stance: { value: 'bullish', entity_id: 'cg:solana' },
      certainty: 'likely',
      condition: null,
      target: 'adoption',
      prediction: null,
      about: ['cg:solana'],
      evidence: [{ span: 0, quote: 'Solana will process most global stablecoin volume.', speaker: { entity_id: 'p:ann', name: 'Ann Lee', role: null }, attribution: 'primary' }],
    }],
    links: [],
    new_entities: [],
  })]);

  const dir = pathToFileURL(`${await mkdtemp(join(tmpdir(), 'fiber-eval-x-'))}/`);
  const xEvalRun: RunClaude = async (req) => {
    if (req.system.includes('fact-checking editor')) {
      return { output: { reviews: [{ key: 'c1', grounded: true, faithful: true, entities: true, target: true, prediction: true, no_outlet: true, speaker: true, kind: true, certainty: true, note: '' }] }, meta: meta(0.01) };
    }
    return {
      output: {
        claims: [{
          key: 'c1',
          statement: 'Ann Lee says Solana will process most global stablecoin volume.',
          kind: 'opinion',
          stance: { value: 'bullish', entity_id: 'cg:solana' },
          certainty: 'likely',
          condition: null,
          target: 'adoption',
          prediction: null,
          about: ['cg:solana'],
          evidence: [{ span: 0, quote: 'Solana will process most global stablecoin volume.', speaker: { entity_id: 'p:ann', name: 'Ann Lee', role: null }, attribution: 'primary' }],
        }],
        links: [],
        new_entities: [],
      },
      meta: meta(0.02),
    };
  };

  const set = await seedArgumentsSet(db, { stage: 'arguments-x', run: xEvalRun, dir });
  assert.equal(set.examples.length, 1);
  assert.equal(set.examples[0].key, 'e1');

  const res = await evalArguments(db, { stage: 'arguments-x', run: xEvalRun, dir });
  assert.equal(res.stage, 'arguments-x');
  assert.equal(res.prompt_version, 'x-v1');
  assert.equal(res.scores.pass, 1);
}));
