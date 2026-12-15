import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import type { RunClaude } from '../src/llm.ts';
import { dueClaims, openCallsOnce, verdictsOnce } from '../src/verdicts/run.ts';
import { meta, withSchema } from './schema.ts';

const VIDEO = '00000000-0000-0000-0000-0000000000d1';
const SAID = '2024-09-01T10:00:00Z';
const DAY = 86_400_000;
const PASS = { grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true, speaker: true, kind: true, note: '' };

type Seed = { id: number; kind: string; prediction?: object | null; target?: string | null; pass?: boolean; source?: string | null; attribution?: string; speaker?: string | null };
// One video window call (id 7) whose claims are reviewed by call 8 (review v3).
// A forecast whose date has passed: the only kind of claim a verdict is spent on.
const DUE = { kind: 'prediction', prediction: { type: 'event', resolves_if: 'Firedancer launches on mainnet by 2025-01-31', threshold: null, target_time: '2025-01-31' }, target: '2025-01-31' };
const SEEDS: Seed[] = [
  { id: 1, ...DUE },
  { id: 2, kind: 'prediction', prediction: { type: 'price', asset: 'cg:solana', threshold: { direction: 'up', value: 200, unit: 'usd' }, target_time: '2025-01-31' }, target: '2025-01-31' },
  { id: 3, kind: 'opinion' },
  { id: 4, kind: 'prediction', prediction: { type: 'event', resolves_if: 'Firedancer ships', threshold: null, target_time: null } },
  { id: 5, ...DUE, pass: false },
  { id: 6, ...DUE, source: null, speaker: null },
  { id: 7, ...DUE, attribution: 'reported' },
  { id: 8, kind: 'fact' },
];

async function seed(db: Db, claims: Seed[] = SEEDS) {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('yt', 'stream', 'u', 1);
    insert into entities (id, type, name, meta) values ('p:greg', 'person', 'Greg Osuri', '{}'), ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana"}'),
      ('cg:nocg', 'asset', 'Nocoin', '{}');
    insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values ('${VIDEO}', 'yt', 'yt1', '${SAID}', 'stopped', 'youtube-captions:en');
    insert into videos (video_id, source_id, title, status, session_id, speaker_id) values ('yt1', 'yt', 'Talk - Greg Osuri (Akash)', 'fetched', '${VIDEO}', 'p:greg');
    insert into episodes (id, source_id, kind, url, title, published_at, stream_session_id) values (1, 'yt', 'stream', 'https://youtu.be/yt1', 'Talk', '${SAID}', '${VIDEO}');
    insert into spans (id, episode_id, ord, text, char_start, char_end, t0, t1, said_at) values (1, 1, 0, 'Firedancer launched on mainnet.', 0, 31, 0, 5, '${SAID}');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (7, 'arguments', 'video-v1', 't', '', 'window', '1:0');`);
  for (const c of claims) await addClaim(db, c);
  await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id, output) values (8, 'review', 'v3', 't', '', 'call', '7', $1)`,
    [JSON.stringify({ reviews: claims.map((c) => ({ key: `c${c.id}`, ...PASS, ...(c.pass === false ? { grounded: false } : {}) })) })]);
}

async function addClaim(db: Db, c: Seed) {
  const speaker = c.speaker === undefined ? 'p:greg' : c.speaker;
  await db.query(
    `insert into claims (id, statement, certainty, prediction, target_time, first_said_at, call_id, kind, draft_key) values ($1, $2, 'likely', $3, $4, $5, 7, $6, $7)`,
    [c.id, c.id === 1 ? 'Firedancer launched on mainnet' : `claim ${c.id}`, c.prediction ? JSON.stringify(c.prediction) : null, c.target ?? null, SAID, c.kind, `c${c.id}`]);
  const evMeta = { quote: 'Firedancer launched on mainnet', attribution: c.attribution ?? 'primary', speaker_name: speaker && 'Greg Osuri', speaker_role: null, speaker_id: speaker,
    speaker_source: c.source === undefined ? 'title' : c.source };
  await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, call_id) values ('claim', $1, 'evidenced_by', 'span', '1', $2, 7)`, [String(c.id), JSON.stringify(evMeta)]);
  if (speaker) await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id) values ('entity', $1, 'voices', 'claim', $2, 7)`, [speaker, String(c.id)]);
}

// The CoinGecko range a price verdict reads, cached so no test reaches the network.
async function seedSolPrices(db: Db) {
  const said = Date.parse(SAID);
  const target = Date.parse('2025-01-31');
  const path = `/coins/solana/market_chart/range?vs_currency=usd&from=${Math.floor((said - DAY) / 1000)}&to=${Math.floor((target + DAY) / 1000)}`;
  const prices = [[said, 130], [Date.parse('2024-11-20'), 240], [Date.parse('2025-01-30'), 190]];
  await db.query('insert into coingecko_cache (cache_key, payload) values ($1, $2)', [path, JSON.stringify({ prices })]);
}

const answer = (output: object): RunClaude => async () => ({ output, meta: meta(0.03) });
const page = (body: string): typeof fetch => async () =>
  new Response(`<html><head><title>News</title></head><body><article><p>${body}</p></article></body></html>`, { headers: { 'content-type': 'text/html' } });
const TRUE_FD = { verdict: 'true', evidence_url: 'https://example.com/fd', evidence_quote: 'Firedancer launched on mainnet', reason: 'the launch was reported' };
const verdicts = (db: Db) => db.query(`select claim_id::int, verdict, method, reason, evidence_url, call_id is not null as has_call from claim_verdicts order by claim_id, id`).then((r) => r.rows);

test('facts, opinions, undated predictions, failed reviews and unknown speakers are never due', () => withSchema('verdicts_due', async (db) => {
  await seed(db);
  const due = await dueClaims(db, 20);
  assert.deepEqual(due.map((c) => c.id), ['1', '2']);
  assert.equal(due[0].speaker, 'Greg Osuri');
  assert.equal(due[0].quote, 'Firedancer launched on mainnet');
  assert.equal(due[1].coingecko_id, 'solana');
  assert.equal(due[1].target_time, '2025-01-31');
  await db.query(`update claims set status = 'retracted' where id = 1`);
  assert.deepEqual((await dueClaims(db, 20)).map((c) => c.id), ['2'], 'retracted claims are not due');
}));

test('a speaker merged in from another claim does not make a claim due', () => withSchema('verdicts_due_merged', async (db) => {
  await seed(db);
  // What resolve.mergePair copies onto claim 6 (no known speaker) from a claim Greg spoke.
  await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, t0, t1, said_at) values (2, 1, 1, 'Firedancer launched on mainnet.', 0, 31, 5, 9, '${SAID}')`);
  await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
    ('claim', '6', 'evidenced_by', 'span', '2', '{"merged_from":"99","quote":"Firedancer launched on mainnet","attribution":"primary","speaker_id":"p:greg","speaker_source":"title"}'),
    ('entity', 'p:greg', 'voices', 'claim', '6', '{"merged_from":"99"}')`);
  assert.deepEqual((await dueClaims(db, 20)).map((c) => c.id), ['1', '2']);
}));

test('a past-due news prediction with a known speaker is due, and a news fact is not', () => withSchema('verdicts_due_news', async (db) => {
  await seed(db, []);
  await db.query(`
    insert into sources (id, kind, url, tier) values ('rss', 'rss', 'https://example.com/feed', 1);
    insert into episodes (id, source_id, kind, url, title, published_at) values (2, 'rss', 'article', 'https://example.com/a', 'News', '${SAID}');
    insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (3, 2, 0, 'Firedancer launched on mainnet.', 0, 31, '${SAID}');
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (9, 'arguments', 'v6', 't', '', 'episode', '2');`);
  const event = (target: string) => ({ type: 'event', resolves_if: 'Firedancer ships', threshold: null, target_time: target });
  const news = [
    { id: 11, kind: 'fact', prediction: null, target: null, speaker: 'p:greg' },
    { id: 12, kind: 'prediction', prediction: event('2025-01-31'), target: '2025-01-31', speaker: 'p:greg' },
    { id: 13, kind: 'prediction', prediction: event('2999-01-31'), target: '2999-01-31', speaker: 'p:greg' },
    { id: 14, kind: 'opinion', prediction: null, target: null, speaker: 'p:greg' },
    { id: 15, kind: 'fact', prediction: null, target: null, speaker: null },
  ];
  for (const c of news) {
    await db.query(
      `insert into claims (id, statement, certainty, prediction, target_time, first_said_at, call_id, kind, draft_key) values ($1, $2, 'likely', $3, $4, $5, 9, $6, $7)`,
      [c.id, `news ${c.id}`, c.prediction && JSON.stringify(c.prediction), c.target, SAID, c.kind, `c${c.id}`]);
    // An article relays what its speaker said: attribution reported, and no speaker_source (that is the video trust check).
    const evMeta = { quote: 'Firedancer launched on mainnet', attribution: 'reported', speaker_name: c.speaker && 'Greg Osuri', speaker_role: null, speaker_id: c.speaker, speaker_source: null };
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, call_id) values ('claim', $1, 'evidenced_by', 'span', '3', $2, 9)`, [String(c.id), JSON.stringify(evMeta)]);
    if (c.speaker) await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id) values ('entity', $1, 'voices', 'claim', $2, 9)`, [c.speaker, String(c.id)]);
  }
  await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id, output) values (10, 'review', 'v3', 't', '', 'call', '9', $1)`,
    [JSON.stringify({ reviews: news.map((c) => ({ key: `c${c.id}`, ...PASS })) })]);
  const due = await dueClaims(db, 20);
  assert.deepEqual(due.map((c) => [c.id, c.kind, c.speaker]), [['12', 'prediction', 'Greg Osuri']]);
}));

test('verdictsOnce settles a price prediction in code', () => withSchema('verdicts_price', async (db) => {
  await seed(db);
  await seedSolPrices(db);
  const r = await verdictsOnce(db, { run: answer(TRUE_FD), fetch: page('Reporters confirmed that Firedancer launched on mainnet this week after years of work.') });
  assert.equal(r.checked, 2);
  const rows = await verdicts(db);
  assert.deepEqual(rows.find((v) => v.claim_id === 2), { claim_id: 2, verdict: 'true', method: 'price', reason: rows.find((v) => v.claim_id === 2).reason, evidence_url: null, has_call: false });
  assert.equal((await db.query(`select count(*)::int n from llm_calls where step = 'verdict' and subject_id = '2'`)).rows[0].n, 0);
}));

test('agent verdict stands only when its quote is on the page', () => withSchema('verdicts_agent', async (db) => {
  await seed(db, SEEDS.filter((c) => c.id !== 2));
  const messages: string[] = [];
  const run: RunClaude = async (req) => {
    messages.push(req.user);
    assert.equal(req.webSearch, true);
    return { output: TRUE_FD, meta: meta(0.03) };
  };
  const r = await verdictsOnce(db, { run, fetch: page('Reporters confirmed that Firedancer launched on mainnet this week after years of work.') });
  assert.deepEqual([r.checked, r.byVerdict, r.errors], [1, { true: 1 }, 0]);
  assert.ok(Math.abs(r.cost_usd - 0.03) < 1e-9);
  assert.ok(messages[0].includes('Firedancer launched on mainnet') && messages[0].includes('Greg Osuri') && messages[0].includes('2024-09-01'));
  assert.ok(messages[0].includes('judge a fact as of said_at'));
  const [v] = await verdicts(db);
  assert.deepEqual([v.verdict, v.method, v.evidence_url, v.has_call], ['true', 'agent', 'https://example.com/fd', true]);
}));

test('agent verdict without its quote on the page is unresolved', () => withSchema('verdicts_agent_miss', async (db) => {
  await seed(db, SEEDS.filter((c) => c.id !== 2));
  await verdictsOnce(db, { run: answer(TRUE_FD), fetch: page('Reporters said the validator client is still in testing and will ship some time next year.') });
  const [v] = await verdicts(db);
  assert.equal(v.verdict, 'unresolved');
  assert.equal(v.method, 'agent');
  assert.ok(v.reason.startsWith('evidence quote not found'), v.reason);
}));

test('agent verdict whose quote is the page headline stands', () => withSchema('verdicts_agent_title', async (db) => {
  await seed(db, SEEDS.filter((c) => c.id !== 2));
  const headline: typeof fetch = async () => new Response(
    '<html><head><title>Firedancer launched on mainnet</title></head><body><article><p>The validator client went live this week after years of work by the team.</p></article></body></html>',
    { headers: { 'content-type': 'text/html' } });
  await verdictsOnce(db, { run: answer(TRUE_FD), fetch: headline });
  const [v] = await verdicts(db);
  assert.equal(v.verdict, 'true', v.reason);
}));

test('agent verdict whose page cannot be fetched is unresolved', () => withSchema('verdicts_agent_fetch', async (db) => {
  await seed(db, SEEDS.filter((c) => c.id !== 2));
  await verdictsOnce(db, { run: answer(TRUE_FD), fetch: async () => new Response('gone', { status: 404 }) });
  const [v] = await verdicts(db);
  assert.equal(v.verdict, 'unresolved');
  assert.ok(v.reason.startsWith('evidence fetch failed: '), v.reason);
}));

test('an unresolved answer or one without a url or quote fetches nothing', () => withSchema('verdicts_nofetch', async (db) => {
  await seed(db, [{ id: 1, ...DUE }, { id: 11, ...DUE }]);
  let fetched = 0;
  const fetch = (async () => { fetched++; return new Response('x'); }) as typeof globalThis.fetch;
  const answers = [
    { verdict: 'unresolved', evidence_url: 'https://example.com/fd', evidence_quote: 'Firedancer launched on mainnet', reason: 'no source' },
    { verdict: 'true', evidence_url: null, evidence_quote: 'Firedancer launched on mainnet', reason: 'trust me' },
  ];
  let i = 0;
  const run: RunClaude = async () => ({ output: answers[i++], meta: meta() });
  await verdictsOnce(db, { run, fetch });
  assert.equal(fetched, 0);
  const rows = await verdicts(db);
  assert.deepEqual(rows.map((v) => [v.claim_id, v.verdict]), [[1, 'unresolved'], [11, 'unresolved']]);
  assert.equal(rows[0].reason, 'no source');
  assert.ok(rows[1].reason.startsWith('evidence missing: '), rows[1].reason);
}));

test('a prediction is due only after its target day is over in UTC', () => withSchema('verdicts_utc', async (db) => {
  const today = (await db.query(`select to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD') d`)).rows[0].d;
  const yesterday = (await db.query(`select to_char((now() at time zone 'utc')::date - 1, 'YYYY-MM-DD') d`)).rows[0].d;
  const event = (target: string) => ({ type: 'event', resolves_if: 'x', threshold: null, target_time: target });
  await seed(db, [{ id: 21, kind: 'prediction', prediction: event(today), target: today }, { id: 22, kind: 'prediction', prediction: event(yesterday), target: yesterday }]);
  // A session far ahead of UTC would already be on the next date.
  const client = await db.connect();
  try {
    await client.query(`set timezone = 'Pacific/Kiritimati'`);
    assert.deepEqual((await dueClaims(client as unknown as Db, 20)).map((c) => c.id), ['22']);
  } finally {
    client.release(true);
  }
}));

test('a price that touches the bar on the target day settles true', () => withSchema('verdicts_target_day', async (db) => {
  await seed(db, [SEEDS[1]]);
  const said = Date.parse(SAID);
  const target = Date.parse('2025-01-31');
  const path = `/coins/solana/market_chart/range?vs_currency=usd&from=${Math.floor((said - DAY) / 1000)}&to=${Math.floor((target + DAY) / 1000)}`;
  const prices = [[said, 130], [Date.parse('2025-01-30'), 190], [Date.parse('2025-01-31T12:00:00Z'), 210]];
  await db.query('insert into coingecko_cache (cache_key, payload) values ($1, $2)', [path, JSON.stringify({ prices })]);
  await verdictsOnce(db, { run: answer(TRUE_FD), fetch: page('x') });
  assert.deepEqual((await verdicts(db)).map((v) => [v.claim_id, v.verdict, v.method]), [[2, 'true', 'price']]);
}));

test('verdictsOnce twice writes no second verdict', () => withSchema('verdicts_twice', async (db) => {
  await seed(db);
  await seedSolPrices(db);
  const opts = { run: answer(TRUE_FD), fetch: page('Reporters confirmed that Firedancer launched on mainnet this week after years of work.') };
  await verdictsOnce(db, opts);
  const second = await verdictsOnce(db, opts);
  assert.equal(second.checked, 0);
  assert.equal((await verdicts(db)).length, 2);
}));

test('price prediction on an asset without coingecko id is unresolved', () => withSchema('verdicts_nocg', async (db) => {
  await seed(db, [{ id: 9, kind: 'prediction', prediction: { type: 'price', asset: 'cg:nocg', threshold: { direction: 'up', value: 10, unit: 'usd' }, target_time: '2025-01-31' }, target: '2025-01-31' }]);
  const run: RunClaude = async () => { throw new Error('no LLM call expected'); };
  const r = await verdictsOnce(db, { run, fetch: page('x') });
  assert.deepEqual(r.byVerdict, { unresolved: 1 });
  const [v] = await verdicts(db);
  assert.deepEqual([v.claim_id, v.verdict, v.method, v.reason], [9, 'unresolved', 'price', 'no coingecko id']);
}));

test('a claim whose agent verdict fails three times is no longer due', () => withSchema('verdicts_cap_agent', async (db) => {
  await seed(db, [{ id: 1, ...DUE }]);
  const run: RunClaude = async () => ({ output: null, meta: { ...meta(0.03), error: 'transport down' } });
  const errors: number[] = [];
  for (let i = 0; i < 4; i++) errors.push((await verdictsOnce(db, { run, fetch: page('x') })).errors);
  assert.deepEqual(errors, [1, 1, 1, 0]);
  assert.deepEqual(await dueClaims(db, 20), []);
  assert.equal((await db.query(`select count(*)::int n from llm_calls where step = 'verdict'`)).rows[0].n, 3);
}));

test('a claim whose price data fails three times is no longer due', () => withSchema('verdicts_cap_price', async (db) => {
  await seed(db, [SEEDS[1]]);
  const said = Date.parse(SAID);
  const path = `/coins/solana/market_chart/range?vs_currency=usd&from=${Math.floor((said - DAY) / 1000)}&to=${Math.floor((Date.parse('2025-01-31') + DAY) / 1000)}`;
  await db.query('insert into coingecko_cache (cache_key, payload) values ($1, $2)', [path, JSON.stringify({ error: 'bad payload' })]);
  const run: RunClaude = async () => { throw new Error('no LLM call expected'); };
  const errors: number[] = [];
  for (let i = 0; i < 4; i++) errors.push((await verdictsOnce(db, { run, fetch: page('x') })).errors);
  assert.deepEqual(errors, [1, 1, 1, 0]);
  assert.deepEqual(await dueClaims(db, 20), []);
  assert.deepEqual(await verdicts(db), [], 'a failure is not a verdict');
}));

// Open calls: a price forecast with a bar and no date ("Solana will reach $500").
const OPEN_NOW = Date.parse('2025-03-01T12:00:00Z');
const open = (id: number, value: number | null): Seed => ({ id, kind: 'prediction', prediction: { type: 'price', asset: 'cg:solana', threshold: { direction: 'up', value, unit: 'usd' }, target_time: null } });
const seedOpenPrices = (db: Db, prices: number[][]) =>
  db.query(`insert into coingecko_cache (cache_key, payload) values ($1, $2) on conflict (cache_key) do update set payload = excluded.payload, fetched_at = now()`,
    [`open-call:solana:${SAID.slice(0, 10)}`, JSON.stringify({ prices })]);

test('an open price call gets a verdict only once its bar is touched, and is looked at once a day', () => withSchema('verdicts_open', async (db) => {
  await seed(db, [open(20, 200), open(21, 1000), open(22, null), { id: 23, ...DUE, prediction: { ...DUE.prediction, target_time: null }, target: null }]);
  await seedOpenPrices(db, [[Date.parse(SAID), 130], [Date.parse('2024-11-20'), 240], [Date.parse('2025-02-28'), 190]]);
  assert.deepEqual(await dueClaims(db, 20), [], 'an open call is never due by date');
  assert.deepEqual(await openCallsOnce(db, { now: OPEN_NOW }), { checked: 2, hit: 1, errors: 0 });
  const rows = await verdicts(db);
  assert.deepEqual(rows.map((v) => [v.claim_id, v.verdict, v.method]), [[20, 'true', 'price']]);
  assert.match(rows[0].reason, /reached 240 on 2024-11-20/);
  assert.deepEqual(await openCallsOnce(db, { now: OPEN_NOW }), { checked: 0, hit: 0, errors: 0 }, 'not looked at twice in a day');
  // A day later the missed call is looked at again, and the price has now touched its bar.
  await db.query(`update open_call_checks set checked_at = checked_at - interval '25 hours'`);
  await seedOpenPrices(db, [[Date.parse(SAID), 130], [Date.parse('2025-03-02'), 1005]]);
  assert.deepEqual(await openCallsOnce(db, { now: OPEN_NOW + DAY }), { checked: 1, hit: 1, errors: 0 });
  assert.deepEqual((await verdicts(db)).map((v) => [v.claim_id, v.verdict]), [[20, 'true'], [21, 'true']]);
}));

test('verdictsOnce also looks at open calls', () => withSchema('verdicts_open_pass', async (db) => {
  await seed(db, [open(20, 200)]);
  await seedOpenPrices(db, [[Date.parse(SAID), 130], [Date.parse('2024-11-20'), 240]]);
  const r = await verdictsOnce(db, { run: answer(TRUE_FD) });
  assert.deepEqual([r.checked, r.open], [0, { checked: 1, hit: 1, errors: 0 }]);
}));

test('the verdict agent is told when a target date was estimated from a vague horizon', () => withSchema('verdicts_estimated', async (db) => {
  await seed(db, [{ id: 1, ...DUE, prediction: { ...DUE.prediction, time_estimated: true } }]);
  const messages: string[] = [];
  const run: RunClaude = async (req) => { messages.push(req.user); return { output: TRUE_FD, meta: meta(0.03) }; };
  await verdictsOnce(db, { run, fetch: page('Reporters confirmed that Firedancer launched on mainnet this week after years of work.') });
  assert.ok(messages[0].includes('Target time: 2025-01-31 (estimated: the speaker gave only a rough horizon)'), messages[0]);
}));
