import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { EntityId } from '../src/claim.ts';
import { markReextract } from '../src/edits.ts';
import type { ClaudeRequest, RunClaude } from '../src/llm.ts';
import { ARGUMENTS_PROMPT, X_PROMPT, type EpisodeInput } from '../src/pipeline/arguments.ts';
import { buildArticleEpisodes } from '../src/pipeline/episodes.ts';
import { lessonAgent, VIDEO_LESSON_AGENT } from '../src/pipeline/memory.ts';
import { reviewMessage, type ReviewInput } from '../src/pipeline/review.ts';
import { pendingEpisodeCount, pipelineOnce, reextractOnce } from '../src/pipeline/run.ts';
import { storyStageLines } from '../src/pipeline/story-stages.ts';
import { buildXEpisodes } from '../src/x/episodes.ts';
import { meta, withSchema } from './schema.ts';

const seedArticleAndX = async (db: Parameters<Parameters<typeof withSchema>[1]>[0]) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('x', 'x', 'https://x.com', 2),
      ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name) values
      ('p:ann', 'person', 'Ann Lee'),
      ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values
      ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('x1', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'Bitcoin will reach $200k by 2027.', now() - interval '30 days', 'in', 'p:ann'),
      ('rss1', 's-rss', 'https://example.com/1', 'Bitcoin rally', 'Bitcoin ' || repeat('institutional inflows keep rising across spot funds. ', 8), now(), 'in', null);
  `);
};

test('an X episode is argued with x-v1', () => withSchema('x_prompt_routing', async (db) => {
  await seedArticleAndX(db);

  const seen: { system: string; user: string }[] = [];
  const run: RunClaude = async (req: ClaudeRequest) => {
    seen.push({ system: req.system, user: req.user });
    const isX = req.user.includes('Source: x\n');
    return {
      output: {
        claims: [isX
          ? {
            key: 'c1',
            statement: 'Ann Lee says Bitcoin will reach $200k by 2027',
            stance: { value: 'bullish', entity_id: 'cg:bitcoin' },
            certainty: 'likely',
            condition: null,
            target: 'price',
            prediction: {
              type: 'price',
              asset: 'cg:bitcoin',
              threshold: { direction: 'up', value: 200000, unit: 'usd' },
              target_time: '2027-12-31',
            },
            kind: 'prediction',
            about: ['cg:bitcoin'],
            evidence: [{
              span: 0,
              quote: 'Bitcoin will reach $200k by 2027.',
              attribution: 'primary',
              speaker: { entity_id: 'p:ann', name: 'Ann Lee', role: null },
            }],
          }
          : {
            key: 'c1',
            statement: 'Bitcoin institutional inflows keep rising across spot funds',
            stance: { value: 'bullish', entity_id: 'cg:bitcoin' },
            certainty: 'certain',
            condition: null,
            target: 'flows',
            prediction: null,
            kind: 'fact',
            about: ['cg:bitcoin'],
            evidence: [{
              span: 1,
              quote: 'institutional inflows keep rising',
              attribution: 'reported',
              speaker: { entity_id: null, name: null, role: null },
            }],
          }],
        links: [],
        new_entities: [],
      },
      meta: meta(),
    };
  };

  const sum = await pipelineOnce(db, { run, streams: false, context: false, maxAgeDays: 7 });
  assert.equal(sum.episodes, 2);
  assert.equal(sum.calls, 2);
  assert.equal(sum.errors, 0);
  assert.equal(sum.filed, 2);

  const calls = (await db.query(`
    select e.source_id, c.prompt_version
    from llm_calls c join episodes e on e.id::text = c.subject_id
    where c.step = 'arguments' and c.subject_kind = 'episode'
    order by e.source_id
  `)).rows;
  assert.deepEqual(calls, [
    { source_id: 's-rss', prompt_version: ARGUMENTS_PROMPT },
    { source_id: 'x', prompt_version: X_PROMPT },
  ]);

  const xCall = seen.find((s) => s.user.includes('Source: x\n'))!;
  const articleCall = seen.find((s) => s.user.includes('Source: s-rss\n'))!;
  assert.ok(xCall.system.includes('Author (X post)'), 'X episode receives the x-v1 system prompt');
  assert.ok(!xCall.system.includes('Span 0 is the title'));
  assert.ok(articleCall.system.includes('Span 0 is the title'), 'article episode receives the article system prompt');

  // --prompt CLI override applies to articles only; X episodes stay on x-v1 and are not re-argued.
  seen.length = 0;
  const override = await pipelineOnce(db, {
    run,
    streams: false,
    context: false,
    maxAgeDays: 7,
    version: 'v99',
    prompt: { version: 'v99', body: 'custom article override prompt' },
  });
  assert.equal(override.calls, 1, 'only the article episode is re-argued under the --prompt override');
  assert.equal(seen[0].system, 'custom article override prompt');
  assert.ok(seen[0].user.includes('Source: s-rss\n'));
}));

test('an X episode is pending under x-v1 only', () => withSchema('x_prompt_pending', async (db) => {
  await seedArticleAndX(db);
  await buildXEpisodes(db);
  await buildArticleEpisodes(db);

  const eps = (await db.query(`select id::text, source_id from episodes order by source_id`)).rows;
  const articleId = eps.find((e) => e.source_id === 's-rss')!.id;
  const xId = eps.find((e) => e.source_id === 'x')!.id;

  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null), 2);
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null, 'article'), 1);
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null, 'x'), 1);

  // A v6 call on the X episode does NOT satisfy x-v1 pending state.
  await db.query(
    `insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id)
     values ('arguments', $1, 'test', '', 'episode', $2)`,
    [ARGUMENTS_PROMPT, xId],
  );
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null, 'x'), 1, 'v6 call does not clear x-v1 pending state');
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null), 2);

  // An x-v1 call on the X episode clears ONLY the X episode; article pending state is unaffected.
  await db.query(
    `insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id)
     values ('arguments', $1, 'test', '', 'episode', $2)`,
    [X_PROMPT, xId],
  );
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null, 'x'), 0, 'X episode is no longer pending after x-v1 call');
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null, 'article'), 1, 'article episode pending state is unaffected');
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null), 1);

  // An x-v1 call on the article episode does NOT clear its v6 pending state.
  await db.query(
    `insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id)
     values ('arguments', $1, 'test', '', 'episode', $2)`,
    [X_PROMPT, articleId],
  );
  assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, null, 'article'), 1);
}));

test('reextractOnce re-argues an X episode with x-v1', () => withSchema('x_prompt_reextract', async (db) => {
  await seedArticleAndX(db);
  await buildXEpisodes(db);

  const run: RunClaude = async () => ({
    output: {
      claims: [{
        key: 'c1',
        statement: 'Ann Lee says Bitcoin will reach $200k by 2027',
        stance: { value: 'bullish', entity_id: 'cg:bitcoin' },
        certainty: 'likely',
        condition: null,
        target: 'price',
        prediction: {
          type: 'price',
          asset: 'cg:bitcoin',
          threshold: { direction: 'up', value: 200000, unit: 'usd' },
          target_time: '2027-12-31',
        },
        kind: 'prediction',
        about: ['cg:bitcoin'],
        evidence: [{
          span: 0,
          quote: 'Bitcoin will reach $200k by 2027.',
          attribution: 'primary',
          speaker: { entity_id: 'p:ann', name: 'Ann Lee', role: null },
        }],
      }],
      links: [],
      new_entities: [],
    },
    meta: meta(),
  });

  const xId = (await db.query(`select id::text from episodes where source_id = 'x'`)).rows[0].id;
  await pipelineOnce(db, { run, streams: false, context: false, maxAgeDays: 7 });
  const claimId = (await db.query(
    `select c.id::text from claims c join llm_calls l on l.id = c.call_id where c.status = 'live' and l.subject_id = $1 limit 1`,
    [xId],
  )).rows[0].id;
  await markReextract(db, claimId, { actor: 'test', reason: 're-check X claim' });

  const re = await reextractOnce(db, { run, context: false });
  assert.equal(re.calls, 1);
  assert.equal(re.errors, 0);

  const versions = (await db.query(
    `select prompt_version from llm_calls where step = 'arguments' and subject_kind = 'episode' and subject_id = $1 order by id`,
    [xId],
  )).rows.map((r) => r.prompt_version);
  assert.deepEqual(versions, [X_PROMPT, X_PROMPT]);
}));

test('x-v1 prompt file exists and names the Author line', async () => {
  assert.equal(X_PROMPT, 'x-v1');
  assert.equal(lessonAgent('arguments', X_PROMPT), 'arguments');
  assert.notEqual(lessonAgent('arguments', X_PROMPT), VIDEO_LESSON_AGENT);
  const body = await readFile(new URL('../prompts/arguments/x-v1.md', import.meta.url), 'utf8');
  assert.ok(body.includes('Author (X post)'), 'x-v1 prompt must name the Author (X post) line');
  assert.ok(!body.includes('Span 0 is the title'), 'x-v1 prompt must not say Span 0 is the title');
  assert.ok(body.includes('(quoting'), 'x-v1 prompt must cover the quoting suffix rule');
  assert.ok(body.includes('Never make the subject of the news the speaker'), 'x-v1 prompt must state the unsourced news fact rule');
  assert.ok(body.includes('BTC just broke $100k'), 'x-v1 prompt must contrast an unsourced headline with the author view');
});

test('storyStageLines says episodes when held for arguments', () => {
  const lines = storyStageLines({ held: 2, stories: null, retired: 0, merge: null, briefs: null }, '', '');
  assert.deepEqual(lines, ['stories: held, 2 episodes still wait for the arguments prompt']);
});

test('reviewMessage shows the author', () => {
  const baseInput: EpisodeInput = {
    episode: {
      id: 'e1',
      source_id: 'x',
      kind: 'article',
      title: 'Ann Lee on X',
      url: 'https://x.com/ann/status/1',
      published_at: new Date('2026-12-10T10:00:00Z'),
      author: { id: 'p:ann', name: 'Ann Lee' },
    },
    spans: [
      { id: 's0', ord: 0, text: 'Bitcoin will reach $200k by 2027.', char_start: 14, char_end: 47, said_at: new Date('2026-12-10T10:00:00Z'), person_id: 'p:ann' },
    ],
    candidates: [
      { id: 'p:ann' as EntityId, name: 'Ann Lee', type: 'person' },
      { id: 'cg:bitcoin' as EntityId, name: 'Bitcoin', type: 'asset', tradable: true },
    ],
  };
  const claims: ReviewInput['claims'] = [{
    key: 'c1',
    statement: 'Ann Lee says Bitcoin will reach $200k by 2027',
    stance: { value: 'bullish', entity_id: 'cg:bitcoin' as EntityId },
    certainty: 'likely',
    condition: null,
    target: 'price',
    prediction: null,
    kind: 'opinion',
    first_said_at: new Date('2026-12-10T10:00:00Z'),
    about: ['cg:bitcoin' as EntityId],
    evidence: [{ span: 0, span_id: 's0', quote: 'Bitcoin will reach $200k by 2027.', attribution: 'primary', speaker: { entity_id: 'p:ann' as EntityId, name: 'Ann Lee', role: null } }],
  }];

  const withAuthor = reviewMessage({ input: baseInput, claims });
  assert.ok(withAuthor.includes('Author (X post): Ann Lee [p:ann]'));

  const withoutAuthor = reviewMessage({
    input: { ...baseInput, episode: { ...baseInput.episode, author: null } },
    claims,
  });
  assert.ok(!withoutAuthor.includes('Author (X post):'));
});
