import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import type { RunClaude } from '../src/llm.ts';
import { argumentsAgent, loadEpisodeInput, pipelineOnce, requestReread, reextractOnce } from '../src/pipeline/run.ts';
import { buildArticleEpisodes } from '../src/pipeline/episodes.ts';
import { runAgent } from '../src/agent.ts';
import { resolveOnce } from '../src/pipeline/resolve.ts';
import { markNoise, markReextract, mergeClaims } from '../src/edits.ts';
import { reviewOnce } from '../src/pipeline/review.ts';
import { ARTICLE_SQL, GOOD_DRAFT, draftClaim, meta, withSchema } from './schema.ts';
import type { ClaudeRequest } from '../src/llm.ts';

const speaker = (entity_id: string | null) => ({ entity_id, name: null, role: null });
const claim = (key: string, about: string, span: number, quote: string, who: string | null) => ({
  key, statement: key, stance: null, certainty: 'likely', condition: null, target: null, prediction: null, about: [about],
  evidence: [{ span, quote, attribution: 'reported', speaker: speaker(who) }],
});
const run: RunClaude = async () => ({
  output: {
    claims: [{ ...claim('c1', 't:rates', 1, 'Powell said rate cut ahead', 'p:powell'), kind: 'fact' }, { ...claim('c2', 'cg:solana', 2, 'SOL rallied', null), stance: { value: 'bullish', entity_id: 'cg:solana' }, kind: 'opinion' },
      claim('c3', 'cg:solana', 2, 'SOL crashed', null)],
    links: [{ from: 'c2', rel: 'supports', to: 'c1' }],
  },
  meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0.01, error: null },
});

test('pipelineOnce builds episodes, files claims with edges, and is idempotent', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'pipeline_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  const log = console.log;
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
      insert into items (id, source_id, url, title, body, published_at, triage) values
        ('a1', 's-rss', 'https://example.com/a1', 'Markets update', E'Powell said rate cut ahead. ' || repeat('Macro analysts noted shifting expectations across treasury desks. ', 3) || E'\n\nSOL rallied. ' || repeat('Spot desks saw steady institutional flows throughout the morning. ', 3), '2026-12-01T10:00:00Z', 'in');
      insert into entities (id, type, name) values
        ('p:powell', 'person', 'Powell'), ('t:rates', 'topic', 'Rates'), ('cg:solana', 'asset', 'Solana');
      insert into entity_aliases (entity_id, alias, mode) values
        ('p:powell', 'Powell', 'word_ci'), ('t:rates', 'rate cut', 'word_ci'), ('cg:solana', 'SOL', 'word_ci');
    `);
    console.log = () => {};
    assert.equal((await pipelineOnce(db, { run, limit: 0, streams: false })).calls, 0, 'limit 0 makes no model call');
    assert.deepEqual(await pipelineOnce(db, { run, streams: false }), { episodes: 1, calls: 1, errors: 0, filed: 2, dropped: 2, cost_usd: 0.01 });
    assert.deepEqual(await pipelineOnce(db, { run, streams: false }), { episodes: 0, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 });
    console.log = log;
    const edges = (await db.query(`select rel, src_kind, dst_kind, meta->>'quote' as quote from edges order by rel, dst_id`)).rows;
    assert.deepEqual(edges.map((e) => e.rel), ['about', 'about', 'evidenced_by', 'evidenced_by', 'supports', 'voices']);
    assert.equal(edges.find((e) => e.rel === 'voices').src_kind, 'entity');
    assert.deepEqual((await db.query(`select step, subject_kind, prompt_version, dropped from llm_calls`)).rows,
      [{ step: 'arguments', subject_kind: 'episode', prompt_version: 'v6', dropped: ['quote not in span 2', 'claim c3: no evidence'] }], 'drop reasons are stored on the call');
    assert.deepEqual((await db.query(`select statement, stance, stance_entity_id, kind from claims order by statement`)).rows, [
      { statement: 'c1', stance: null, stance_entity_id: null, kind: 'fact' },
      { statement: 'c2', stance: 'bullish', stance_entity_id: 'cg:solana', kind: 'opinion' },
    ], 'a coin candidate is tradable, so its stance is filed with it');

    console.log = () => {};
    assert.equal((await pipelineOnce(db, { run, streams: false, version: 'v2', prompt: { version: 'v2', body: 'test' } })).filed, 2);
    console.log = log;
    const byVersion = (await db.query(
      `select l.prompt_version, c.status, count(*)::int as n from claims c join llm_calls l on l.id = c.call_id group by 1, 2 order by 1, 2`)).rows;
    assert.deepEqual(byVersion, [
      { prompt_version: 'v2', status: 'live', n: 2 },
      { prompt_version: 'v6', status: 'retracted', n: 2 },
    ], 'a new prompt version retracts the earlier version\'s claims');
    assert.equal((await db.query(`select 1 from edges where rel = 'supports'`)).rowCount, 2, 'edges are kept');
  } finally {
    console.log = log;
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});

const SESSION = '00000000-0000-0000-0000-00000000000a';
const PLAIN = '00000000-0000-0000-0000-00000000000b';

test('a stream session reaches claims: spans, noise, speakers, windows, and is idempotent', () => withSchema('pipeline_stream_test', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status) values
      ('${SESSION}', 'bb', 'v', '2026-12-01T10:00:00Z', 'stopped'),
      ('${PLAIN}', 'bb', 'v2', '2026-12-01T12:00:00Z', 'stopped');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${SESSION}', 1, 0, 3, 'I''m Guy Johnson.', 'S1'),
      ('${SESSION}', 2, 4, 9, 'Subscribers can watch Bitcoin coverage on the hub.', 'S2'),
      ('${SESSION}', 3, 10, 14, 'Bitcoin will hit a new high this month.', 'S1'),
      ('${PLAIN}', 1, 0, 3, 'Bitcoin is falling today.', null);
    insert into stream_speakers (session_id, label, name, evidence, confidence, method) values
      ('${SESSION}', 'S1', 'Guy Johnson', 'GUY JOHNSON', 0.9, 'caption');
  `);
  const calls: ClaudeRequest[] = [];
  const meta = { model: 'test', duration_ms: 1, usage: null, cost_usd: 0.01, error: null };
  const run: RunClaude = async (req) => {
    calls.push(req);
    const props = (req.schema as any).properties;
    if (props.labels) {
      const ords = [...req.user.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
      return { output: { labels: ords.map((ord) => ({ ord, noise: /Subscribers/.test(req.user.split('\n')[ord] ?? '') ? 'promo' : 'conversation' })) }, meta };
    }
    if (/falling/.test(req.user)) return { output: { claims: [claim('c1', 'cg:bitcoin', 0, 'Bitcoin is falling today', null)], links: [] }, meta };
    return { output: { claims: [{ ...claim('c1', 'cg:bitcoin', 2, 'Bitcoin will hit a new high this month', 'p:guy-johnson'), evidence: [{ span: 2, quote: 'Bitcoin will hit a new high this month', attribution: 'primary', speaker: speaker('p:guy-johnson') }] }], links: [] }, meta };
  };

  const first = await pipelineOnce(db, { run, streams: 'only' });
  assert.deepEqual([first.calls, first.filed, first.errors], [2, 2, 0]);
  assert.deepEqual([first.streams!.spans, first.streams!.noise.labelled, first.streams!.assigned], [4, 4, 2]);
  assert.ok(Math.abs(first.cost_usd - 0.04) < 1e-9, 'cost counts every stage: 2 noise, 2 arguments');

  const argCalls = calls.filter((c) => (c.schema as any).properties.claims);
  assert.ok(argCalls.every((c) => !/Subscribers/.test(c.user)), 'promo turns never reach arguments');
  assert.match(argCalls.find((c) => /new high/.test(c.user))!.user, /\[2\] \(S1 = Guy Johnson; p:guy-johnson\) Bitcoin will hit a new high this month/);
  assert.ok(calls.every((c) => !(c.schema as any).properties.speakers), 'the box names the voices: Fiber makes no naming call');

  const voices = (await db.query(`select src_id from edges where rel = 'voices'`)).rows;
  assert.deepEqual(voices, [{ src_id: 'p:guy-johnson' }]);
  const said = (await db.query(`
    select to_char(c.first_said_at at time zone 'UTC', 'HH24:MI:SS') as t from claims c order by 1`)).rows.map((r) => r.t);
  assert.deepEqual(said, ['10:00:10', '12:00:00'], 'claims sit on the global clock: session start plus t0');
  assert.deepEqual((await db.query(`select distinct subject_kind, prompt_version from llm_calls where step = 'arguments'`)).rows, [{ subject_kind: 'window', prompt_version: 'stream-v4' }]);

  const again = await pipelineOnce(db, { run, streams: 'only' });
  assert.deepEqual([again.calls, again.filed, again.streams!.spans, again.streams!.noise.calls], [0, 0, 0, 0]);

  // A speech backlog pulled late lands a new turn in a window already argued: the window is argued again and the
  // new call's claims replace the old ones.
  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ('${PLAIN}', 2, 20, 22, 'And it keeps falling.', 'S9')`);
  const late = await pipelineOnce(db, { run, streams: 'only' });
  assert.deepEqual([late.streams!.spans, late.calls, late.filed], [1, 1, 1]);
  assert.deepEqual((await db.query(`select status, count(*)::int n from claims group by 1 order by 1`)).rows, [{ status: 'live', n: 2 }, { status: 'retracted', n: 1 }]);
  assert.equal((await pipelineOnce(db, { run, streams: 'only' })).calls, 0);
}));

// Re-extraction: claims marked reextract send their subject back to the arguments agent.
const answer = (output: object, error: string | null = null): RunClaude => async () => ({ output, meta: { ...meta(), error } });

test('reextractOnce re-reads a flagged article and replaces its claims', () => withSchema('reextract_article', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: answer(GOOD_DRAFT), streams: false });
  const [c1] = (await db.query(`select id::text from claims where statement = 'c1'`)).rows.map((r) => r.id);
  await markReextract(db, c1, { actor: 'human:test', reason: 'speaker misheard' });
  const r = await reextractOnce(db, { run: answer({ claims: [draftClaim('n1', 'cg:solana', 2, 'SOL rallied', null)], links: [] }) });
  assert.deepEqual({ subjects: r.subjects, calls: r.calls, errors: r.errors, retracted: r.retracted, filed: r.filed }, { subjects: 1, calls: 1, errors: 0, retracted: 1, filed: 1 });
  assert.deepEqual((await db.query(`select statement, status, reextract from claims order by id`)).rows, [
    { statement: 'c1', status: 'retracted', reextract: 'speaker misheard' },
    { statement: 'c2', status: 'retracted', reextract: null },
    { statement: 'n1', status: 'live', reextract: null },
  ]);
  assert.deepEqual((await db.query(`select subject_kind, subject_id from llm_calls order by id`)).rows.map((c) => c.subject_kind), ['episode', 'episode']);
  assert.equal((await reextractOnce(db, { run: answer(GOOD_DRAFT) })).calls, 0, 'nothing is flagged any more');
}));

test('three failed re-reads stop', () => withSchema('reextract_errors', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: answer(GOOD_DRAFT), streams: false });
  await markReextract(db, (await db.query(`select id::text from claims where statement = 'c1'`)).rows[0].id, { actor: 'human:test', reason: 'x' });
  let calls = 0;
  for (let i = 0; i < 4; i++) calls += (await reextractOnce(db, { run: answer({}, 'boom') })).calls;
  assert.equal(calls, 3);
}));

test('reextractOnce re-reads a stream window without the span marked noise', () => withSchema('reextract_window', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into stream_sessions (id, source_id, video_id, status) values ('${SESSION}', 'bb', 'v', 'stopped');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 'live', '${SESSION}');
    insert into spans (id, episode_id, ord, text, char_start, char_end, t0, t1, said_at, noise) values
      (1, 1, 0, 'Bitcoin goes to the moon this week.', 0, 1, 5, 9, '2026-12-01T10:00:05Z', 'conversation'),
      (2, 1, 1, 'Buy our Bitcoin course today, link below.', 0, 1, 10, 14, '2026-12-01T10:00:10Z', 'conversation');
    insert into span_mentions (span_id, entity_id, alias) values (1, 'cg:bitcoin', 'Bitcoin'), (2, 'cg:bitcoin', 'Bitcoin');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (7, 'arguments', 'stream-v3', 't', '', 'window', '1:0');
    insert into claims (id, statement, stance, certainty, first_said_at, call_id) values (1, 'Buy the course', null, 'likely', '2026-12-01T10:00:10Z', 7);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('claim', '1', 'evidenced_by', 'span', '2', '{"attribution":"primary"}'), ('claim', '1', 'about', 'entity', 'cg:bitcoin', '{}');
  `);
  await markNoise(db, '2', 'promo', { actor: 'human:test', reason: 'an ad' });
  let user = '';
  const run: RunClaude = async (req: ClaudeRequest) => { user = req.user; return { output: { claims: [], links: [] }, meta: meta() }; };
  const r = await reextractOnce(db, { run });
  assert.equal(r.calls, 1);
  assert.match(user, /goes to the moon/);
  assert.doesNotMatch(user, /course/);
  assert.deepEqual((await db.query(`select status from claims`)).rows, [{ status: 'retracted' }]);
  assert.deepEqual((await db.query(`select subject_id, prompt_version from llm_calls where id <> 7`)).rows, [{ subject_id: '1:0', prompt_version: 'stream-v4' }]);
}));

test('a re-extracted merge survivor gives its loser back', () => withSchema('reextract_survivor', async (db) => {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: answer(GOOD_DRAFT), streams: false });
  // A second article saying c2 again, merged into the first one's c2.
  await db.query(`
    insert into episodes (id, source_id, kind, url, title, published_at) values (99, 's-rss', 'article', 'u2', 'b', '2026-12-01T11:00:00Z');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (99, 99, 0, 'SOL rallied again.', 0, 1, '2026-12-01T11:00:00Z');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (900, 'arguments', 'v4', 't', '', 'episode', '99');
    insert into claims (id, statement, stance, certainty, first_said_at, call_id) values (900, 'c2', null, 'likely', '2026-12-01T11:00:00Z', 900);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('claim', '900', 'evidenced_by', 'span', '99', '{"attribution":"reported"}'), ('claim', '900', 'about', 'entity', 'cg:solana', '{}');
  `);
  const survivor = (await db.query(`select id::text from claims where statement = 'c2' and id <> 900`)).rows[0].id;
  await mergeClaims(db, survivor, '900', { actor: 'human:test', reason: 'same' });
  await markReextract(db, survivor, { actor: 'human:test', reason: 'x' });
  await reextractOnce(db, { run: answer({ claims: [], links: [] }) });
  assert.equal((await db.query(`select status from claims where id = 900`)).rows[0].status, 'merged');
  await resolveOnce(db, { run: answer({ verdict: 'different', reason: 'x', events: [] }) });
  assert.equal((await db.query(`select status from claims where id = 900`)).rows[0].status, 'live');
}));

test('a window left with no conversation is retracted, not argued, and does not block other subjects', () => withSchema('reextract_empty', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
    insert into stream_sessions (id, source_id, video_id, status) values ('${SESSION}', 'bb', 'v', 'stopped');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 'live', '${SESSION}');
    insert into spans (id, episode_id, ord, text, char_start, char_end, t0, t1, said_at, noise) values
      (1, 1, 0, 'Buy our Bitcoin course today.', 0, 1, 5, 9, '2026-12-01T10:00:05Z', 'conversation');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (7, 'arguments', 'stream-v3', 't', '', 'window', '1:0');
    insert into claims (id, statement, stance, certainty, first_said_at, call_id) values (1, 'Buy the course', null, 'likely', '2026-12-01T10:00:05Z', 7);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('claim', '1', 'evidenced_by', 'span', '1', '{"attribution":"primary"}');
  `);
  await markNoise(db, '1', 'promo', { actor: 'human:test', reason: 'an ad' });
  const r = await reextractOnce(db, { run: answer({ claims: [], links: [] }) });
  assert.deepEqual({ calls: r.calls, retracted: r.retracted }, { calls: 0, retracted: 1 });
  assert.equal((await reextractOnce(db, { run: answer({ claims: [], links: [] }) })).subjects, 0);
}));

test('pipelineOnce with concurrency argues every episode once, never more than N at a time', () => withSchema('pipeline_concurrency', async (db) => {
  await db.query(ARTICLE_SQL);
  await db.query(`insert into items (id, source_id, url, title, body, published_at, triage)
    select 'a' || n, 's-rss', 'https://example.com/a' || n, 'Update ' || n, 'Powell said rate cut ahead. ' || repeat('x', 300), '2026-12-01T10:00:00Z', 'in'
    from generate_series(2, 6) n`);
  let inFlight = 0, peak = 0;
  const seen: string[] = [];
  const run: RunClaude = async (req: ClaudeRequest) => {
    seen.push(req.user);
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    return { output: { claims: [], links: [] }, meta: meta() };
  };
  const s = await pipelineOnce(db, { run, streams: false, context: false, concurrency: 3 });
  assert.equal(s.calls, 6);
  assert.equal(new Set(seen).size, 6, 'each episode argued once');
  assert.equal(peak, 3);
}));

test('an org not yet known to be tradable keeps a stance only once the verifier finds its listing', () => withSchema('arguments_verify', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('a1', 's-rss', 'https://example.com/a1', 'Chip news', E'Nvidia beat earnings. ' || repeat('Chip demand remained strong across data centers. ', 4) || E'\n\nThe SEC sued a broker. ' || repeat('Regulators cited disclosure lapses in retail accounts. ', 4), '2026-12-01T10:00:00Z', 'in');
    insert into entities (id, type, name) values ('o:nvidia', 'org', 'Nvidia'), ('o:sec', 'org', 'SEC');
    insert into entity_aliases (entity_id, alias, mode) values ('o:nvidia', 'Nvidia', 'word_ci'), ('o:sec', 'SEC', 'exact_cs');
  `);
  await buildArticleEpisodes(db);
  const { rows: [ep] } = await db.query('select id::text from episodes');
  const input = await loadEpisodeInput(db, ep.id);
  assert.deepEqual(input.candidates.map((c) => [c.id, c.tradable]), [['o:nvidia', false], ['o:sec', false]]);

  const checked: string[] = [];
  const agent = await argumentsAgent('v6', { version: 'v6', body: 'test' }, {
    enableCoinGeckoTools: false,
    verifyTradable: async (org) => { checked.push(org.name); return org.id === 'o:nvidia' ? { coingecko_stock_id: 'nvidia-xstock' } : null; },
  });
  const run: RunClaude = async () => {
    return {
      output: {
        claims: [
          { ...draftClaim('c1', 'o:nvidia', 1, 'Nvidia beat earnings', null), stance: { value: 'bullish', entity_id: 'o:nvidia' } },
          { ...draftClaim('c2', 'o:sec', 2, 'The SEC sued a broker', null), stance: { value: 'bearish', entity_id: 'o:sec' } },
        ],
        links: [],
      },
      meta: meta(),
    };
  };
  const r = await runAgent(db, agent, { kind: 'episode', id: ep.id }, input, run);
  assert.equal(r.error, null);
  assert.deepEqual(checked.sort(), ['Nvidia', 'SEC']);
  assert.deepEqual((await db.query(`select id, meta from entities order by id`)).rows, [
    { id: 'o:nvidia', meta: { coingecko_stock_id: 'nvidia-xstock' } },
    { id: 'o:sec', meta: {} },
  ], 'a found listing is saved on the entity');
  assert.deepEqual((await db.query(`select statement, stance, stance_entity_id from claims order by statement`)).rows, [
    { statement: 'c1', stance: 'bullish', stance_entity_id: 'o:nvidia' },
    { statement: 'c2', stance: null, stance_entity_id: null },
  ], 'an unverified org loses the stance, not the claim');
  assert.deepEqual((await db.query(`select dropped from llm_calls`)).rows, [{ dropped: ['claim c2: stance on non-tradable o:sec'] }]);
}));

test('video windows use video-v4 and live windows keep stream-v4', () => withSchema('pipeline_video_test', async (db) => {
  const VIDEO = '00000000-0000-0000-0000-0000000000c1';
  const LIVE = '00000000-0000-0000-0000-0000000000c2';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('p:greg-osuri', 'person', 'Greg Osuri');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values
      ('${VIDEO}', 'bb', 'yt1', '2024-09-01T10:00:00Z', 'stopped', 'youtube-captions:en'),
      ('${LIVE}', 'bb', 'live1', '2026-12-01T12:00:00Z', 'stopped', null);
    insert into videos (video_id, source_id, title, status, session_id, speaker_id) values ('yt1', 'bb', 'Greg Osuri: Keynote', 'fetched', '${VIDEO}', 'p:greg-osuri');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${VIDEO}', 1, 0, 5, 'Bitcoin will be worth more next year.', null),
      ('${LIVE}', 1, 0, 3, 'Bitcoin is falling today.', null);
  `);
  const meta = { model: 'test', duration_ms: 1, usage: null, cost_usd: 0, error: null };
  const messages: string[] = [];
  const run: RunClaude = async (req) => {
    const props = (req.schema as any).properties;
    if (props.labels) {
      const ords = [...req.user.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
      return { output: { labels: ords.map((ord) => ({ ord, noise: 'conversation' })) }, meta };
    }
    messages.push(req.user);
    return { output: { claims: [{ ...claim('c1', 'cg:bitcoin', 0, 'Bitcoin', null), kind: 'opinion' }], links: [] }, meta };
  };
  await pipelineOnce(db, { run, streams: 'only' });
  const rows = (await db.query(`select prompt_version, count(*)::int n from llm_calls where step = 'arguments' group by 1 order by 1`)).rows;
  assert.deepEqual(rows, [{ prompt_version: 'stream-v4', n: 1 }, { prompt_version: 'video-v4', n: 1 }]);
  assert.equal(messages.filter((m) => m.includes('Likely speaker (from title): Greg Osuri [p:greg-osuri]')).length, 1);
  assert.deepEqual((await db.query(`select kind from claims order by id`)).rows.map((r) => r.kind), ['opinion', 'opinion'], 'live windows file a kind too');
  assert.equal((await db.query(`select count(*)::int n from video_claims`)).rows[0].n, 1);
  assert.equal((await pipelineOnce(db, { run, streams: 'only' })).calls, 0);
}));

test('pipelineOnce fetches full text before building episodes and skips items that stay short', () => withSchema('pipeline_fulltext', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('fetched', 's-rss', 'https://example.com/fetched', 'Fetched story', 'Short headline.', now() - interval '1 hour', 'in'),
      ('failed', 's-rss', 'https://example.com/failed', 'Paywalled story', 'Short headline.', now() - interval '1 hour', 'in');
  `);
  const seen: string[] = [];
  const s = await pipelineOnce(db, {
    run: answer({ claims: [], links: [] }),
    streams: false,
    context: false,
    lookUp: async (url) => {
      seen.push(url);
      if (url.endsWith('/fetched')) return { outcome: 'found', text: 'Full story text. '.repeat(40), image: null };
      return { outcome: 'retry', image: null, text: null };
    },
  });
  assert.deepEqual(seen.sort(), ['https://example.com/failed', 'https://example.com/fetched']);
  assert.equal(s.episodes, 1);
  assert.equal(s.calls, 1);
  assert.deepEqual((await db.query('select title from episodes')).rows.map((r) => r.title), ['Fetched story']);
}));

test('a new prompt version does not re-argue an episode built from a bare headline', () => withSchema('pipeline_headline_episode', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, article_text, published_at, triage) values
      ('h', 's-rss', 'https://example.com/h', 'Headline only', 'Short.', $1, now(), 'in'),
      ('f', 's-rss', 'https://example.com/f', 'Full story', $1, null, now(), 'in');
    insert into episodes (id, source_id, kind, url, title, published_at) values (1, 's-rss', 'article', 'u-h', 'Headline only', now()), (2, 's-rss', 'article', 'u-f', 'Full story', now());
    insert into episode_items (episode_id, item_id) values (1, 'h'), (2, 'f');
    insert into spans (episode_id, ord, text, char_start, char_end, said_at) values
      (1, 0, 'Headline only', 0, 13, now()), (1, 1, 'Short.', 15, 21, now()), (2, 0, 'Full story', 0, 10, now()), (2, 1, $1, 12, 412, now());
  `.replaceAll('$1', `'${'x'.repeat(400)}'`));
  const s = await pipelineOnce(db, { run: answer({ claims: [], links: [] }), streams: false, context: false, limit: 0 });
  assert.equal(s.calls, 0);
  const argued = await pipelineOnce(db, { run: answer({ claims: [], links: [] }), streams: false, context: false });
  assert.equal(argued.calls, 1, 'only the full episode is argued, though the headline item has full text now');
  assert.deepEqual((await db.query(`select subject_id from llm_calls where step = 'arguments'`)).rows, [{ subject_id: '2' }]);
}));

test('pipelineOnce with no age cutoff keeps the gate to its own 7-day default', () => withSchema('pipeline_gate_default', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('old', 's-rss', 'https://example.com/old', 'Old item', 'Old.', now() - interval '30 days', 'out'),
      ('new', 's-rss', 'https://example.com/new', 'New item', 'New.', now() - interval '1 day', 'out');
  `);
  await pipelineOnce(db, { run: answer({ extract: false, reason: 'no' }), streams: false, context: false, maxAgeDays: null, lookUp: async () => ({ outcome: 'retry', image: null, text: null }) });
  assert.deepEqual((await db.query(`select item_id from llm_calls where step = 'gate' order by item_id`)).rows, [{ item_id: 'new' }]);
}));

test('a video is read whole: no noise call, new entities and topics are created, and later windows see the whole talk', () => withSchema('pipeline_video_whole', async (db) => {
  const VIDEO = '00000000-0000-0000-0000-0000000000d1';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:solana', 'Solana', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status, kind) values ('${VIDEO}', 'bb', 'yt1', '2026-11-19T10:00:00Z', 'stopped', 'video');
    insert into videos (video_id, source_id, title, status, session_id, description) values ('yt1', 'bb', 'Investing in Physical AI', 'fetched', '${VIDEO}', E'Jack Pearson of RoboStrategy\\non robots.');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ('${VIDEO}', 1, 0, 5, 'The market for physical AI will be larger. We are tokenized on Solana.', 'S1'),
      ('${VIDEO}', 2, 200, 205, 'Path Robotics won a 600 million dollar contract.', 'S2');
  `);
  const requests: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    const props = (req.schema as any).properties;
    if (props.labels) throw new Error('a video turn was sent to the noise agent');
    if (props.reviews) {
      const keys = [...req.user.matchAll(/^key: (\S+)$/gm)].map((m) => m[1]);
      return { output: { reviews: keys.map((key) => ({ key, grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true, speaker: true, kind: true, certainty: true, stance: true, note: '' })) }, meta: meta() };
    }
    requests.push(req);
    const first = req.user.includes('Turns:\n[0] ');
    return { output: first
      ? { claims: [{ ...claim('c1', 'new:n1', 0, 'The market for physical AI will be larger', null), kind: 'opinion' }], links: [], new_entities: [{ key: 'n1', name: 'physical AI', type: 'topic' }, { key: 'n9', name: 'Unused Corp', type: 'org' }] }
      : { claims: [{ ...claim('c1', 'new:n1', 1, 'Path Robotics won a 600 million dollar contract', null), kind: 'fact' }], links: [], new_entities: [{ key: 'n1', name: 'Path Robotics', type: 'org' }] }, meta: meta() };
  };
  const s = await pipelineOnce(db, { run, streams: 'only' });
  assert.equal(s.filed, 2);
  assert.equal((await db.query(`select count(*)::int n from llm_calls where step = 'noise'`)).rows[0].n, 0);
  assert.deepEqual((await db.query(`select noise, noise_call_id from spans order by ord`)).rows, [{ noise: 'conversation', noise_call_id: null }, { noise: 'conversation', noise_call_id: null }]);
  assert.deepEqual((requests[0].schema as any).properties.new_entities.items.properties.type.enum, ['person', 'org', 'topic']);
  assert.ok(requests[0].user.includes('Description: Jack Pearson of RoboStrategy on robots.'));
  assert.deepEqual((await db.query(`select id, type, meta->>'origin' as origin from entities where meta ? 'origin' order by id`)).rows,
    [{ id: 'o:path-robotics', type: 'org', origin: 'agent' }, { id: 't:physical-ai', type: 'topic', origin: 'agent' }], 'a proposal no claim uses is not created');
  // The second window never says Solana or physical AI: both come from the rest of the talk.
  assert.ok(requests[1].user.includes('- cg:solana | Solana | asset'));
  assert.ok(requests[1].user.includes('- t:physical-ai | physical AI | topic'));
  assert.deepEqual((await db.query(`select e.dst_id from claims c join edges e on e.src_id = c.id::text and e.rel = 'about' where c.status = 'live' order by c.id`)).rows.map((r) => r.dst_id), ['t:physical-ai', 'o:path-robotics']);
  assert.equal((await pipelineOnce(db, { run, streams: 'only' })).calls, 0, 'argued once');
  // The review reads the stored drafts with the entities their proposals became, and sees the voice of each turn.
  const seen: string[] = [];
  const judge: RunClaude = async (req) => { seen.push(req.user); return run(req); };
  const r = await reviewOnce(db, { run: judge, subjects: 'window', limit: null });
  assert.deepEqual([r.reviewed, r.errors], [2, 0]);
  assert.ok(seen.some((m) => m.includes('[0] (S1) The market for physical AI')));
  assert.ok(seen.some((m) => m.includes('about: t:physical-ai (physical AI)')));
}));

test('a video turn the noise agent labelled earlier is read again, and a label set by a person is kept', () => withSchema('pipeline_video_relabel', async (db) => {
  const VIDEO = '00000000-0000-0000-0000-0000000000d2';
  await db.query(`
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:solana', 'Solana', 'word_ci');
    insert into stream_sessions (id, source_id, video_id, started_at, status, kind) values ('${VIDEO}', 'bb', 'yt1', '2026-11-19T10:00:00Z', 'stopped', 'video');
    insert into videos (video_id, source_id, title, status, session_id) values ('yt1', 'bb', 'Keynote', 'fetched', '${VIDEO}');
    insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'bb', 'stream', 'u', 'Keynote', '${VIDEO}');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (1, 'noise', 'v1', 't', '', 'span', '1');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id, error) values (2, 'noise', 'v1', 't', '', 'span', '3', 'credit'), (3, 'noise', 'v1', 't', '', 'span', '3', 'credit'), (4, 'noise', 'v1', 't', '', 'span', '3', 'credit');
    insert into spans (id, episode_id, ord, text, char_start, char_end, t0, t1, said_at, voice_label, noise, noise_call_id) values
      (1, 1, 0, 'Solana shipped a new client.', 0, 1, 0, 5, now(), 'S1', 'promo', 1),
      (2, 1, 1, 'Buy our Solana course.', 0, 1, 6, 9, now(), 'S1', 'promo', null),
      (3, 1, 2, 'Solana fees fell.', 0, 1, 10, 15, now(), 'S1', null, null);
    insert into span_mentions (span_id, entity_id, alias) values (1, 'cg:solana', 'Solana'), (2, 'cg:solana', 'Solana'), (3, 'cg:solana', 'Solana');
    select setval(pg_get_serial_sequence('llm_calls', 'id'), 10);
  `);
  const messages: string[] = [];
  const run: RunClaude = async (req) => {
    if ((req.schema as any).properties.labels) throw new Error('a video turn was sent to the noise agent');
    messages.push(req.user);
    return { output: { claims: [], links: [], new_entities: [] }, meta: meta() };
  };
  await pipelineOnce(db, { run, streams: 'only' });
  assert.deepEqual((await db.query('select noise from spans order by id')).rows.map((r) => r.noise), ['conversation', 'promo', 'conversation'],
    'the noise agent\'s label and the turn it gave up on are freed; the person\'s label stays');
  assert.equal(messages.length, 1);
  assert.ok(messages[0].includes('[0] (S1) Solana shipped') && messages[0].includes('[2] (S1) Solana fees fell') && !messages[0].includes('Buy our'));
}));

const videoSetup = (id: string, title: string, segs: [number, string, string][], description = '') => `
    insert into sources (id, kind, url, tier) values ('bb', 'stream', 'u', 1);
    insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana'), ('cg:zcash', 'asset', 'Zcash');
    insert into entity_aliases (entity_id, alias, mode) values ('cg:solana', 'Solana', 'word_ci'), ('cg:zcash', 'ZEC', 'exact_cs');
    insert into stream_sessions (id, source_id, video_id, started_at, status, kind) values ('${id}', 'bb', 'yt1', '2026-11-19T10:00:00Z', 'stopped', 'video');
    insert into videos (video_id, source_id, title, status, session_id, description) values ('yt1', 'bb', '${title}', 'fetched', '${id}', '${description}');
    insert into stream_segments (session_id, seq, t0, t1, text, speaker) values
      ${segs.map(([t0, text, voice], i) => `('${id}', ${i + 1}, ${t0}, ${t0 + 5}, '${text}', '${voice}')`).join(', ')};`;

test('a later video window sees the claims and the last turn of the windows before it, and may link to those claims', () => withSchema('pipeline_video_earlier', async (db) => {
  await db.query(videoSetup('00000000-0000-0000-0000-0000000000e1', 'Debate', [
    [0, 'Every treasury company is an ETF.', 'S1'], [100, 'We compounded Solana per share at roughly', 'S2'], [200, '33 percent. I disagree with that.', 'S1']]));
  const requests: string[] = [];
  const run: RunClaude = async (req) => {
    requests.push(req.user);
    const first = requests.length === 1;
    const earlier = /^- (e\d+) \| c1$/m.exec(req.user)?.[1];
    return { output: first
      ? { claims: [{ ...claim('c1', 'cg:solana', 0, 'Every treasury company is an ETF', null), kind: 'opinion' }], links: [], new_entities: [] }
      : { claims: [{ ...claim('c9', 'cg:solana', 2, 'I disagree with that', null), kind: 'fact' }], links: [{ from: 'c9', rel: 'attacks', to: earlier }], new_entities: [] }, meta: meta() };
  };
  const s = await pipelineOnce(db, { run, streams: 'only', context: false });
  assert.deepEqual([s.calls, s.filed, s.dropped], [2, 2, 0]);
  assert.ok(!requests[0].includes('Claims already filed') && !requests[0].includes('Turn before this window'), 'the first window has nothing before it');
  assert.ok(requests[1].includes('Turn before this window'));
  assert.ok(requests[1].includes('[1] (S2) We compounded Solana per share at roughly'));
  assert.ok(requests[1].indexOf('[1] (S2) We compounded') < requests[1].indexOf('Turns:'), 'the turn before is shown ahead of the window, not inside it');
  const ids = (await db.query(`select id::text, statement from claims where status = 'live' order by id`)).rows;
  assert.deepEqual((await db.query(`select src_id, dst_id from edges where rel = 'attacks'`)).rows, [{ src_id: ids[1].id, dst_id: ids[0].id }],
    'the rebuttal is linked to the claim it answers, filed three minutes earlier');
}));

test('a video window sees the entities its title and description name, though no turn says them', () => withSchema('pipeline_video_titled', async (db) => {
  await db.query(videoSetup('00000000-0000-0000-0000-0000000000e2', 'SOL, ZEC and Privacy', [[0, 'There is no such thing as a privacy coin like z cash.', 'S1']]));
  const requests: string[] = [];
  const run: RunClaude = async (req) => { requests.push(req.user); return { output: { claims: [], links: [], new_entities: [] }, meta: meta() }; };
  await pipelineOnce(db, { run, streams: 'only', context: false });
  assert.ok(requests[0].includes('- cg:zcash | Zcash | asset'));
}));

test('an account error (no credit, an expired login) stops the pass and does not use up a window\'s attempts', () => withSchema('pipeline_account_error', async (db) => {
  await db.query(videoSetup('00000000-0000-0000-0000-0000000000e3', 'Talk', [[0, 'Solana is fast.', 'S1'], [200, 'Solana is cheap.', 'S2']]));
  let credit = false;
  const run: RunClaude = async () => {
    if (!credit) return { output: null, meta: { ...meta(), error: 'anthropic HTTP 400: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}' } };
    return { output: { claims: [], links: [], new_entities: [] }, meta: meta() };
  };
  const log = console.log;
  console.log = () => {};
  try {
    for (let pass = 0; pass < 5; pass++) {
      const s = await pipelineOnce(db, { run, streams: 'only', context: false });
      assert.deepEqual([s.calls, s.errors], [1, 1], 'one failed call, then the pass stops: the next window would fail the same way');
    }
    credit = true;
    const s = await pipelineOnce(db, { run, streams: 'only', context: false });
    assert.deepEqual([s.calls, s.errors], [2, 0], 'both windows are read once the account works, after more than three failed passes');
  } finally { console.log = log; }
}));

test('an error of the subject itself still gives up after three attempts', () => withSchema('pipeline_subject_error', async (db) => {
  await db.query(videoSetup('00000000-0000-0000-0000-0000000000e4', 'Talk', [[0, 'Solana is fast.', 'S1']]));
  const run: RunClaude = async () => ({ output: { nonsense: true }, meta: meta() });
  const log = console.log;
  console.log = () => {};
  try {
    let calls = 0;
    for (let pass = 0; pass < 5; pass++) calls += (await pipelineOnce(db, { run, streams: 'only', context: false })).calls;
    assert.equal(calls, 3);
  } finally { console.log = log; }
}));

test('a new video prompt version does not read a window again on its own: a re-read is asked for, video by video', () => withSchema('pipeline_video_reread', async (db) => {
  await db.query(videoSetup('00000000-0000-0000-0000-0000000000e5', 'Talk', [[0, 'Solana is fast.', 'S1'], [200, 'Solana is cheap.', 'S2']]));
  const run: RunClaude = async () => ({ output: { claims: [], links: [], new_entities: [] }, meta: meta() });
  assert.equal((await pipelineOnce(db, { run, streams: 'only', context: false })).calls, 2, 'a window never read is read without asking');
  // The same windows as an older version left them.
  await db.query(`update llm_calls set prompt_version = 'video-v2' where step = 'arguments'`);
  assert.equal((await pipelineOnce(db, { run, streams: 'only', context: false })).calls, 0, 'the new version alone starts nothing');
  assert.deepEqual(await requestReread(db, ['nope']), [], 'an unknown video asks for nothing');
  assert.deepEqual(await requestReread(db, ['yt1']), ['yt1']);
  assert.equal((await pipelineOnce(db, { run, streams: 'only', context: false })).calls, 2, 'asked for, both windows are read at the new version');
  assert.equal((await pipelineOnce(db, { run, streams: 'only', context: false })).calls, 0);
  assert.deepEqual((await db.query(`select prompt_version, count(*)::int n from llm_calls where step = 'arguments' group by 1 order by 1`)).rows,
    [{ prompt_version: 'video-v2', n: 2 }, { prompt_version: 'video-v4', n: 2 }]);
}));

test('a re-read of every video is asked for with all, and covers only fetched videos', () => withSchema('pipeline_video_reread_all', async (db) => {
  await db.query(videoSetup('00000000-0000-0000-0000-0000000000e6', 'Talk', [[0, 'Solana is fast.', 'S1']]));
  await db.query(`insert into videos (video_id, source_id, title, status) values ('yt2', 'bb', 'Waiting', 'pending')`);
  assert.deepEqual(await requestReread(db, 'all'), ['yt1']);
}));
