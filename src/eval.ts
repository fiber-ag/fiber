import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import type { Db } from './db/pool.ts';
import { closestStory, STORY_THRESHOLD, STORY_WINDOW_HOURS, type StoryCandidate } from './dedup.ts';
import { judge, leversFromEnv, normalize, type Known, type Status } from './extract.ts';
import { runClaude, type ClaudeMeta, type RunClaude } from './llm.ts';
import { BATCH_SIZE, BATCH_VERSION, batchMessage, buildBatchSchema, routeBatch } from './batch.ts';
import { askGate } from './gate.ts';
import { closedWindows, windowItem, type Segment } from './poll.ts';
import { buildSchema, keepCandidates, loadPrompt, schemaFor, userMessage, type Candidate, type Extracted } from './prompt.ts';
import { loadAliases } from './registry.ts';
import { relabel, sessionSpeakers } from './speakers.ts';
import { buildMatcher } from './triage.ts';

// Replays stored extraction inputs through a variant and scores it against the stored Sonnet v2 outputs.
// Runs are cached per variant and item under eval/runs/, so nothing measured is paid for twice.

const DIR = new URL('../eval/', import.meta.url);
const RUNS = new URL('runs/', DIR);
export const BUDGET_USD = Number(process.env.FIBER_EVAL_BUDGET_USD ?? 8);
const STOP_AT_USD = BUDGET_USD - 0.25;
// Lets a gate re-measurement (another model or CLI) keep its own run file beside the original.
const GATE_RUN = process.env.FIBER_EVAL_GATE_RUN ?? 'gate';
const AUTH_ERROR = /subscription|unauthori[sz]ed|\b40[13]\b|not logged in|api key|authentication/i;

export type EvalItem = { item_id: string; source_id: string; source_kind: 'rss' | 'stream'; ref_call_id: string; ref_model: string };
export type EvalSet = { seed: string; created_at: string; items: EvalItem[]; streams: { session_id: string; until_t: number }[] };

export type Sig = { statement: string; quote: string; entities: string[]; major: boolean; status: Status; attribution?: Extracted['attribution'] };
export type CallRec = { model: string; ms: number | null; cost: number; usage: Record<string, number> | null; error: string | null; share: number };
export type ItemRun = { calls: CallRec[]; signals: Sig[]; extract?: boolean; reason?: string | null };
export type Run = Record<string, ItemRun>;

export type Loaded = EvalItem & {
  title: string;
  body: string;
  input: string;
  at: number;
  candidates: Candidate[];
  known: string[];
  ref: Sig[];
  refCall: CallRec;
};

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export const PER_SOURCE = 8;

// Every item with a successful Sonnet v2 call, its latest such call as the reference, at most PER_SOURCE per source.
// Sources are interleaved round-robin (each source's items in seeded hash order), so any prefix of the set is
// stratified by source too. The set only grows: `prior` stays as it is and new items are appended after it, so
// runs cached for the prior items stay valid when sources that were still backlogged get their references.
export async function selectSet(db: Db, seed: string, prior?: EvalSet): Promise<EvalSet> {
  const rows: (EvalItem & { k: string })[] = (await db.query(
    `select distinct on (c.item_id) c.item_id, i.source_id, src.kind as source_kind, c.id::text as ref_call_id, c.model as ref_model
     from llm_calls c join items i on i.id = c.item_id join sources src on src.id = i.source_id
     where c.step = 'extract' and c.prompt_version = 'v2' and c.model like '%sonnet%' and c.error is null
     order by c.item_id, c.id desc`,
  )).rows.map((r) => ({ ...r, k: hash(`${seed}:${r.item_id}`) }));
  const items: EvalItem[] = [...(prior?.items ?? [])];
  const have = new Set(items.map((i) => i.item_id));
  const bySource = new Map<string, typeof rows>();
  for (const r of rows.filter((r) => !have.has(r.item_id)).sort((a, b) => a.k.localeCompare(b.k))) {
    bySource.set(r.source_id, [...(bySource.get(r.source_id) ?? []), r]);
  }
  const room = (source: string) => PER_SOURCE - items.filter((i) => i.source_id === source).length;
  const queues = [...bySource.keys()].sort().map((s) => bySource.get(s)!.slice(0, Math.max(0, room(s))));
  for (let round = 0; queues.some((q) => q.length > round); round++) {
    for (const q of queues) {
      if (!q[round]) continue;
      const { k: _, ...item } = q[round];
      items.push(item);
    }
  }
  // Stream sessions are re-windowed offline up to the segments recorded when the set is written, so a live
  // session does not grow the set between runs.
  const streams = (await db.query(
    `select s.id as session_id, max(g.t1) as until_t from stream_sessions s join stream_segments g on g.session_id = s.id
     where s.started_at is not null group by s.id order by min(s.started_at)`,
  )).rows;
  return { seed, created_at: prior?.created_at ?? new Date().toISOString(), items, streams };
}

export function parseInput(input: string): { candidates: Candidate[]; known: string[] } {
  const lines = input.split('\n');
  const c = lines.lastIndexOf('Candidate entities:');
  const k = lines.lastIndexOf('Already known (last 7 days):');
  const candidates = lines.slice(c + 1, k).filter((l) => l.startsWith('- ')).map((l) => {
    const [id, name, type] = l.slice(2).split(' | ');
    return { id, name, type: type as Candidate['type'] };
  });
  const known = lines.slice(k + 1).filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  return { candidates, known: known.length === 1 && known[0] === 'none' ? [] : known };
}

export function callRec(meta: ClaudeMeta, share = 1): CallRec {
  return { model: meta.model, ms: meta.duration_ms, cost: (meta.cost_usd ?? 0) * share, usage: meta.usage, error: meta.error, share };
}

// Labels override the stored flags: a hidden signal is not a reference positive, a labelled major is major.
export async function loadItems(db: Db, set: EvalItem[]): Promise<Loaded[]> {
  const calls = new Map((await db.query(
    `select c.id::text, c.input, c.model, c.duration_ms, c.usage, i.title, i.body, extract(epoch from i.ingested_at) * 1000 as at
     from llm_calls c join items i on i.id = c.item_id where c.id = any($1::bigint[])`,
    [set.map((e) => e.ref_call_id)],
  )).rows.map((r) => [r.id, r]));
  const sigs = (await db.query(
    `select s.call_id::text, s.statement, s.quote, coalesce(l.major, s.major) as major, array_agg(se.entity_id order by se.entity_id) as entities
     from signals s join signal_entities se on se.signal_id = s.id left join labels l on l.signal_id = s.id
     where s.call_id = any($1::bigint[]) and s.status = 'ok' and coalesce(l.show, true)
     group by s.id, l.major order by s.id`,
    [set.map((e) => e.ref_call_id)],
  )).rows;
  return set.map((e) => {
    const c = calls.get(e.ref_call_id);
    return {
      ...e,
      title: c.title,
      body: c.body,
      input: c.input,
      at: Number(c.at),
      ...parseInput(c.input),
      ref: sigs.filter((s) => s.call_id === e.ref_call_id).map(({ call_id: _, ...s }) => ({ ...s, status: 'ok' as const })),
      refCall: { model: c.model, ms: c.duration_ms, cost: c.usage?.cost_usd ?? 0, usage: c.usage, error: null, share: 1 },
    };
  });
}

// Statuses as the live path would store them, judged against the known statements the stored input carried.
export function judgeAll(signals: Extracted[], item: Pick<Loaded, 'title' | 'body' | 'candidates' | 'known'>): Sig[] {
  const ids = item.candidates.map((c) => c.id);
  const known: Known[] = item.known.map((statement) => ({ statement, quote: '', entities: ids }));
  return signals.map((s) => {
    const { status, entities } = judge(s, item, known);
    return { statement: s.statement, quote: s.quote, entities: entities.map((e) => e.id), major: s.major, status, ...(s.attribution ? { attribution: s.attribution } : {}) };
  });
}

// ---- run storage and budget

export async function readRun(variant: string): Promise<Run> {
  try {
    return JSON.parse(await readFile(new URL(`${variant}.json`, RUNS), 'utf8'));
  } catch {
    return {};
  }
}

async function writeRun(variant: string, run: Run) {
  await mkdir(RUNS, { recursive: true });
  await writeFile(new URL(`${variant}.json`, RUNS), `${JSON.stringify(run, null, 1)}\n`);
}

export async function spent(): Promise<number> {
  let total = 0;
  for (const f of await readdir(RUNS).catch(() => [])) {
    if (!f.endsWith('.json') || f === 'report.json') continue;
    const run: Run = JSON.parse(await readFile(new URL(f, RUNS), 'utf8'));
    for (const r of Object.values(run)) for (const c of r.calls) total += c.cost;
  }
  return total;
}

// Runs `fn` for every key not already in the variant's run file, saving after each, and stops before the budget.
export async function runCached<T>(
  variant: string, jobs: { key: string | string[]; job: T }[], fn: (job: T) => Promise<Run>, concurrency = 3,
): Promise<Run> {
  const run = await readRun(variant);
  let total = await spent();
  const todo = jobs.filter((j) => [j.key].flat().some((k) => !run[k]));
  console.log(`${variant}: ${jobs.length - todo.length} cached, ${todo.length} to run, eval spend so far $${total.toFixed(3)}`);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < todo.length) {
      if (total >= STOP_AT_USD) throw new Error(`eval budget: $${total.toFixed(3)} spent of $${BUDGET_USD}, stopping`);
      const j = todo[next++];
      const out = await fn(j.job);
      // An account or auth failure is not a measurement: stop the run and keep nothing from this job.
      const failed = Object.values(out).flatMap((r) => r.calls).find((c) => c.error && AUTH_ERROR.test(c.error));
      if (failed) {
        next = todo.length;
        throw new Error(`eval stopped on an auth error, nothing stored for this job: ${failed.error}`);
      }
      Object.assign(run, out);
      const cost = Object.values(out).flatMap((r) => r.calls).reduce((a, c) => a + c.cost, 0);
      total += cost;
      done++;
      await writeRun(variant, run);
      const keys = [j.key].flat();
      const note = keys.map((k) => out[k]?.extract === undefined ? `${out[k]?.signals.filter((s) => s.status === 'ok').length ?? 0} ok` : out[k].extract ? 'yes' : 'no').join(',');
      console.log(`[${variant} ${done}/${todo.length}] ${keys[0].slice(0, 12)} ${note} $${cost.toFixed(4)} (eval spend $${total.toFixed(3)})`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return run;
}

// ---- variants that call a model

// The stored input replayed through v2, with the CLI's default thinking ('v2') or without it ('v2-nothink').
// 'v2-cli' is the same replay run by whatever `claude` binary is first on PATH (to compare CLI versions).
type ReplayVariant = 'v2' | 'v2-nothink' | 'v2-cli' | 'v4-cli' | 'v5-cli' | 'v6-cli';
const REPLAYS: ReplayVariant[] = ['v2', 'v2-nothink', 'v2-cli', 'v4-cli', 'v5-cli', 'v6-cli'];

export async function runV2(items: Loaded[], variant: ReplayVariant, run: RunClaude = runClaude): Promise<Run> {
  const prompt = await loadPrompt(variant.endsWith('-cli') ? variant.slice(0, -4) : 'v2');
  const thinking = variant !== 'v2-nothink';
  return runCached(variant, items.map((it) => ({ key: it.item_id, job: it })), async (it) => {
    const ids = it.candidates.map((c) => c.id);
    const { output, meta } = await run({ system: prompt.body, schema: schemaFor(prompt.version, ids), user: it.input, thinking });
    const signals = keepCandidates((output as { signals?: Extracted[] } | null)?.signals ?? [], ids);
    return { [it.item_id]: { calls: [callRec(meta)], signals: judgeAll(signals, it) } };
  });
}

export async function runGate(items: Loaded[], run: RunClaude = runClaude): Promise<Run> {
  return runCached(GATE_RUN, items.map((it) => ({ key: it.item_id, job: it })), async (it) => {
    const g = await askGate(it, run);
    return { [it.item_id]: { calls: [callRec(g.meta)], signals: [], extract: g.extract, reason: g.reason } };
  });
}

// Gate decisions on "gate" sources that have no reference yet (still backlogged when the set was cut): no recall
// number, only a list a human can check, so macro releases such as CPI or payrolls are seen to pass.
async function gateUnreferenced(db: Db, set: EvalSet, policy: Policy, run: RunClaude = runClaude) {
  const inSet = new Set(set.items.map((i) => i.source_id));
  const sources = [...policy].filter(([id, p]) => p === 'gate' && !inSet.has(id)).map(([id]) => id);
  const items = (await db.query(
    `select * from (
       select i.id as item_id, i.source_id, i.title, i.body,
              row_number() over (partition by i.source_id order by md5('fiber-eval-1:' || i.id)) as k,
              (select json_agg(json_build_object('id', e.id, 'name', e.name, 'type', e.type) order by e.id)
               from item_mentions m join entities e on e.id = m.entity_id where m.item_id = i.id) as candidates
       from items i where i.triage = 'in' and i.source_id = any($1)) x
     where k <= 6 order by source_id, k`,
    [sources],
  )).rows;
  const out = await runCached('gate-unreferenced', items.map((it) => ({ key: it.item_id, job: it })), async (it) => {
    const g = await askGate(it, run);
    return { [it.item_id]: { calls: [callRec(g.meta)], signals: [], extract: g.extract, reason: g.reason } };
  });
  for (const it of items) console.log(`  ${out[it.item_id].extract ? 'yes' : 'NO '} ${it.source_id.padEnd(19)} ${it.title.slice(0, 70)}  (${out[it.item_id].reason})`);
}

// Batches of up to five gate-passed RSS items of one source, in ingestion order.
export function batches(items: Loaded[]): Loaded[][] {
  const bySource = Object.groupBy([...items].sort((a, b) => a.at - b.at), (it) => it.source_id);
  return Object.keys(bySource).sort().flatMap((s) => {
    const xs = bySource[s]!;
    return Array.from({ length: Math.ceil(xs.length / BATCH_SIZE) }, (_, n) => xs.slice(n * BATCH_SIZE, (n + 1) * BATCH_SIZE));
  });
}

// Batch and stream runs follow FIBER_EXTRACT_THINKING like the live path; runs without thinking are stored apart.
const THINKING = leversFromEnv().thinking;
const named = (variant: string) => (THINKING ? variant : `${variant}-nothink`);

export async function runBatch(items: Loaded[], run: RunClaude = runClaude): Promise<Run> {
  const prompt = await loadPrompt(BATCH_VERSION);
  return runCached(named('batch'), batches(items).map((b) => ({ key: b.map((it) => it.item_id), job: b })), async (b) => {
    // What was known before the batch: the known list of its earliest-extracted item. A union would include
    // statements the later items' known lists learned from the earlier items of this very batch.
    const known = [...b].sort((x, y) => Number(x.ref_call_id) - Number(y.ref_call_id))[0].known;
    const { output, meta } = await run({ system: prompt.body, schema: buildBatchSchema(b), user: batchMessage(b, known), thinking: THINKING });
    const routed = routeBatch(output, b);
    const error = meta.error ?? (output !== null && !Array.isArray((output as { items?: unknown }).items) ? 'no items array' : null);
    return Object.fromEntries(b.map((it, n) => [it.item_id, { calls: [callRec({ ...meta, error }, 1 / b.length)], signals: judgeAll(routed[n], it) }]));
  }, 2);
}

// ---- stream windows, re-cut offline from recorded segments

export type StreamWindow = Pick<Loaded, 'title' | 'body' | 'candidates' | 'known'> & { key: string; session_id: string; t0: number; t1: number; input: string };

export async function streamWindows(db: Db, streams: EvalSet['streams'], spanS: number): Promise<{ windows: number; seconds: number; in: StreamWindow[] }> {
  const match = buildMatcher(await loadAliases(db));
  const entities = new Map((await db.query('select id, name, type from entities')).rows.map((e) => [e.id, e as Candidate]));
  let windows = 0;
  let seconds = 0;
  const kept: StreamWindow[] = [];
  for (const { session_id, until_t } of streams) {
    const s = (await db.query('select id, source_id, video_id, started_at from stream_sessions where id = $1', [session_id])).rows[0];
    const segs: Segment[] = (await db.query(
      'select id, t0, t1, text, speaker from stream_segments where session_id = $1 and t1 <= $2 order by t0, seq, id',
      [session_id, until_t],
    )).rows;
    if (!segs.length) continue;
    seconds += segs.at(-1)!.t1 - segs[0].t0;
    const speakers = await sessionSpeakers(db, session_id);
    const linked = speakers.map((v) => v.entity_id).filter((id): id is string => id !== null);
    for (const w of closedWindows(segs, Infinity, true, spanS)) {
      windows++;
      const { item } = windowItem(s, w);
      const mentions = match(`${item.title}\n${item.body}`);
      if (!mentions.length) continue;
      const ids = [...new Set([...mentions.map((m) => m.entity_id), ...linked])].sort();
      const candidates = ids.map((id) => entities.get(id)!);
      const body = relabel(item.body, new Map(speakers.map((v) => [v.label, v])));
      const input = userMessage({ source_id: s.source_id, source_kind: 'stream', title: item.title, body, candidates }, []);
      kept.push({ key: `${session_id}:${Math.floor(w.t0)}`, session_id, t0: w.t0, t1: w.t1, title: item.title, body: item.body, candidates, known: [], input });
    }
  }
  return { windows, seconds, in: kept };
}

export async function runStream(variant: string, windows: StreamWindow[], run: RunClaude = runClaude): Promise<Run> {
  const prompt = await loadPrompt('v2');
  return runCached(named(variant), windows.map((w) => ({ key: w.key, job: w })), async (w) => {
    const { output, meta } = await run({ system: prompt.body, schema: buildSchema(w.candidates.map((c) => c.id)), user: w.input, thinking: THINKING });
    const signals = (output as { signals?: Extracted[] } | null)?.signals ?? [];
    return { [w.key]: { calls: [callRec(meta)], signals: judgeAll(signals, w) } };
  }, 2);
}

// The live 90 s windows' stored v2 ok signals, per session, up to the recorded cut.
async function streamRef(db: Db, streams: EvalSet['streams']): Promise<Map<string, Sig[]>> {
  const rows = (await db.query(
    `select i.stream_session_id::text as session_id, s.statement, s.quote, s.major, array_agg(se.entity_id) as entities
     from signals s join signal_entities se on se.signal_id = s.id join items i on i.id = s.item_id
     join llm_calls c on c.id = s.call_id join stream_sessions ss on ss.id = i.stream_session_id
     where s.status = 'ok' and c.prompt_version = 'v2' and c.model like '%sonnet%'
       and i.stream_session_id = any($1::uuid[])
       and i.published_at <= ss.started_at + make_interval(secs => ($2::float8[])[array_position($1::uuid[], ss.id)])
     group by s.id, i.stream_session_id`,
    [streams.map((s) => s.session_id), streams.map((s) => s.until_t)],
  )).rows;
  const by = new Map<string, Sig[]>();
  for (const { session_id, ...r } of rows) by.set(session_id, [...(by.get(session_id) ?? []), { ...r, status: 'ok' }]);
  return by;
}

// ---- scoring

const words = (s: string) => new Set(normalize(s).toLowerCase().split(/[^\p{L}\p{N}%$.]+/u).filter((w) => w.length > 1));

function overlap(a: string, b: string, min: number): boolean {
  const [x, y] = [normalize(a).toLowerCase(), normalize(b).toLowerCase()];
  if (x && y && (x.includes(y) || y.includes(x))) return true;
  const [p, q] = [words(a), words(b)];
  let both = 0;
  for (const w of p) if (q.has(w)) both++;
  return p.size + q.size > 0 && both / (p.size + q.size - both) >= min;
}

// Same fact: a shared entity and an overlapping quote, or a near-identical statement when the quotes differ
// (the headline and the body often carry the same fact).
export function sameSignal(a: Pick<Sig, 'quote' | 'statement' | 'entities'>, b: Pick<Sig, 'quote' | 'statement' | 'entities'>): boolean {
  return a.entities.some((e) => b.entities.includes(e)) && (overlap(a.quote, b.quote, 0.5) || overlap(a.statement, b.statement, 0.6));
}

export type Outcome = { key: string; source_id: string; calls: CallRec[]; signals: Sig[]; ref: Sig[] };
export type Score = {
  items: number;
  calls: number;
  errors: number;
  cost: number;
  ms: number | null;
  tokens: Record<string, number>;
  ok: number;
  costPerOk: number | null;
  recall: { n: number; of: number };
  major: { n: number; of: number };
  precision: { n: number; of: number };
  missed: { key: string; source_id: string; ref: string[] }[];
  droppedMajor: { key: string; statement: string }[];
  unmatched: { key: string; source_id: string; statement: string; quote: string }[];
};

export function score(outcomes: Outcome[]): Score {
  const calls = outcomes.flatMap((o) => o.calls);
  const timed = calls.filter((c) => c.ms !== null && !c.error);
  const tokens: Record<string, number> = {};
  for (const c of calls) for (const [k, v] of Object.entries(c.usage ?? {})) if (k !== 'cost_usd') tokens[k] = (tokens[k] ?? 0) + v * c.share;
  const s: Score = {
    items: outcomes.length,
    calls: calls.reduce((a, c) => a + c.share, 0),
    errors: calls.filter((c) => c.error).length,
    cost: calls.reduce((a, c) => a + c.cost, 0),
    ms: timed.length ? timed.reduce((a, c) => a + c.ms!, 0) / timed.length : null,
    tokens,
    ok: 0,
    costPerOk: null,
    recall: { n: 0, of: 0 },
    major: { n: 0, of: 0 },
    precision: { n: 0, of: 0 },
    missed: [],
    droppedMajor: [],
    unmatched: [],
  };
  for (const o of outcomes) {
    const ok = o.signals.filter((x) => x.status === 'ok');
    s.ok += ok.length;
    if (o.ref.length) {
      s.recall.of++;
      if (ok.length) s.recall.n++;
      else s.missed.push({ key: o.key, source_id: o.source_id, ref: o.ref.map((r) => r.statement) });
    }
    for (const r of o.ref.filter((r) => r.major)) {
      s.major.of++;
      if (ok.some((v) => sameSignal(v, r))) s.major.n++;
      else s.droppedMajor.push({ key: o.key, statement: r.statement });
    }
    for (const v of ok) {
      s.precision.of++;
      if (o.ref.some((r) => sameSignal(v, r))) s.precision.n++;
      else s.unmatched.push({ key: o.key, source_id: o.source_id, statement: v.statement, quote: v.quote });
    }
  }
  s.costPerOk = s.ok ? s.cost / s.ok : null;
  return s;
}

// The shipping rule: keep >= 95% of reference-positive items and every reference major signal.
export function passes(s: Score): boolean {
  return s.recall.n >= 0.95 * s.recall.of && s.major.n === s.major.of;
}

export const pct = (x: { n: number; of: number }) => (x.of ? `${((100 * x.n) / x.of).toFixed(1)}% (${x.n}/${x.of})` : '-');

export function refOutcome(it: Loaded): Outcome {
  return { key: it.item_id, source_id: it.source_id, calls: [it.refCall], signals: it.ref, ref: it.ref };
}

export async function readSet(): Promise<EvalSet> {
  return JSON.parse(await readFile(new URL('set.json', DIR), 'utf8'));
}

export async function writeSet(set: EvalSet) {
  await mkdir(DIR, { recursive: true });
  await writeFile(new URL('set.json', DIR), `${JSON.stringify(set, null, 1)}\n`);
}

export async function writeReport(report: unknown) {
  await mkdir(RUNS, { recursive: true });
  await writeFile(new URL('report.json', RUNS), `${JSON.stringify(report, null, 1)}\n`);
}

// ---- pre-LLM levers, simulated over every triaged-in item

export type Pair = { id: string; title: string; source_id: string; of: string; ofTitle: string; ofSource: string; score: number };

// Replays the live dedup rule in ingestion order: each RSS item against the earlier non-repeat RSS items of the
// last 48 h. Every non-repeat is assumed extracted, as it is live once it passes its source policy.
export async function simulateStories(db: Db, threshold = STORY_THRESHOLD): Promise<{ repeats: Map<string, Pair>; closest: Pair[] }> {
  const items: (StoryCandidate & { at: number })[] = (await db.query(
    `select i.id, i.source_id, i.title, extract(epoch from i.ingested_at) * 1000 as at, array_agg(m.entity_id) as entities
     from items i join sources src on src.id = i.source_id join item_mentions m on m.item_id = i.id
     where i.triage = 'in' and src.kind = 'rss' group by i.id order by i.ingested_at, i.id`,
  )).rows.map((r) => ({ ...r, at: Number(r.at) }));
  const byId = new Map(items.map((i) => [i.id, i]));
  const kept: typeof items = [];
  const repeats = new Map<string, Pair>();
  const closest: Pair[] = [];
  for (const item of items) {
    const earlier = kept.filter((e) => e.at >= item.at - STORY_WINDOW_HOURS * 3_600_000);
    const best = closestStory(item, earlier);
    const pair = best && { id: item.id, title: item.title, source_id: item.source_id, of: best.id, ofTitle: byId.get(best.id)!.title, ofSource: byId.get(best.id)!.source_id, score: best.score };
    if (pair) closest.push(pair);
    if (pair && pair.score >= threshold) repeats.set(item.id, pair);
    else kept.push(item);
  }
  return { repeats, closest };
}

async function dedupReport(db: Db, threshold: number) {
  const { repeats, closest } = await simulateStories(db, threshold);
  console.log(`closest cross-source title per RSS item (shared entity, 48 h), by token-set Jaccard:`);
  for (const lo of [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3]) {
    const bin = closest.filter((p) => p.score >= lo && p.score < lo + 0.1 + (lo === 0.9 ? 0.01 : 0));
    console.log(`  ${lo.toFixed(1)}-${(lo + 0.1).toFixed(1)}: ${bin.length}`);
    for (const p of bin.slice(0, 6)) console.log(`      ${p.score.toFixed(2)} ${p.source_id}: ${p.title.slice(0, 70)}\n           ${p.ofSource}: ${p.ofTitle.slice(0, 70)}`);
  }
  const recent = (await db.query(
    `select i.id from items i join sources src on src.id = i.source_id
     where i.triage = 'in' and i.ingested_at > now() - interval '3 days'`,
  )).rows.map((r) => r.id);
  const removed = recent.filter((id) => repeats.has(id)).length;
  console.log(`threshold ${threshold}: ${removed} of ${recent.length} triaged-in items of the last 3 days are repeats (${((100 * removed) / recent.length).toFixed(1)}% of extract calls)`);
}

// ---- report rows

export type Row = { name: string; scope: string; score: Score; ships: boolean | null };

function printRows(rows: Row[]) {
  const head = ['variant', 'items', 'calls', 'cost', '$/ok', 'mean s', 'item recall', 'major kept', 'precision', 'ships'];
  const cells = rows.map((r) => [
    r.name, String(r.score.items), r.score.calls.toFixed(1), `$${r.score.cost.toFixed(3)}`,
    r.score.costPerOk === null ? '-' : `$${r.score.costPerOk.toFixed(4)}`, r.score.ms === null ? '-' : (r.score.ms / 1000).toFixed(1),
    pct(r.score.recall), pct(r.score.major), pct(r.score.precision), r.ships === null ? '' : r.ships ? 'yes' : 'NO',
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  for (const line of [head, ...cells]) console.log(line.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(`  ${r.name}: ${r.scope}`);
}


type Policy = Map<string, 'gate' | 'always'>;

async function readPolicy(): Promise<Policy> {
  const sources: { id: string; extract?: 'gate' | 'always' }[] = JSON.parse(await readFile(new URL('../registry/sources.json', import.meta.url), 'utf8'));
  return new Map(sources.map((s) => [s.id, s.extract ?? 'always']));
}

type Spec = { dedup?: boolean; gate?: 'all' | 'policy'; batch?: boolean };
type Ctx = { repeats: Map<string, Pair>; policy: Policy; gate: Run; batch: Run };

// What the live path would spend and keep on one item under a lever combination; null when a needed run is missing.
function plan(it: Loaded, spec: Spec, ctx: Ctx): Outcome | null {
  const base = { key: it.item_id, source_id: it.source_id, ref: it.ref };
  if (spec.dedup && ctx.repeats.has(it.item_id)) return { ...base, calls: [], signals: [] };
  const gated = spec.gate === 'all' || (spec.gate === 'policy' && ctx.policy.get(it.source_id) === 'gate');
  const calls: CallRec[] = [];
  if (gated) {
    const g = ctx.gate[it.item_id];
    if (!g) return null;
    calls.push(...g.calls);
    if (!g.extract) return { ...base, calls, signals: [] };
  }
  if (spec.batch && gated && it.source_kind === 'rss') {
    const b = ctx.batch[it.item_id];
    return b ? { ...base, calls: [...calls, ...b.calls], signals: b.signals } : null;
  }
  return { ...base, calls: [...calls, it.refCall], signals: it.ref };
}

function planned(items: Loaded[], spec: Spec, ctx: Ctx): Outcome[] | null {
  const out = items.map((it) => plan(it, spec, ctx));
  return out.every((o) => o !== null) ? (out as Outcome[]) : null;
}

async function loadCtx(db: Db): Promise<Ctx> {
  return { repeats: (await simulateStories(db)).repeats, policy: await readPolicy(), gate: await readRun(GATE_RUN), batch: await readRun(named('batch')) };
}

export async function reportRows(items: Loaded[], ctx: Ctx): Promise<Row[]> {
  const rows: Row[] = [{ name: 'v2 reference', scope: 'stored Sonnet v2 outputs, all eval items', score: score(items.map(refOutcome)), ships: null }];
  const v2 = await readRun('v2');
  const rerun = items.filter((it) => v2[it.item_id]);
  const replay = (it: Loaded, run: Run): Outcome => ({ ...refOutcome(it), calls: run[it.item_id].calls, signals: run[it.item_id].signals });
  if (rerun.length) {
    rows.push({ name: 'v2 ref (floor subset)', scope: `stored outputs on the ${rerun.length} rerun items`, score: score(rerun.map(refOutcome)), ships: null });
    rows.push({ name: 'v2 rerun (noise floor)', scope: `Sonnet v2 replay of the stored input on ${rerun.length} items, against the stored output`, score: score(rerun.map((it) => replay(it, v2))), ships: null });
  }
  const cli = await readRun('v2-cli');
  const other = items.filter((it) => cli[it.item_id]);
  if (other.length) {
    const s = score(other.map((it) => replay(it, cli)));
    const models = [...new Set(other.flatMap((it) => cli[it.item_id].calls.map((c) => c.model)))].join(', ');
    rows.push({ name: 'v2 other CLI', scope: `Sonnet v2 replay by another claude CLI (${models}) on ${other.length} items`, score: s, ships: passes(s) });
  }
  for (const v of ['v4', 'v5', 'v6']) {
    const run = await readRun(`${v}-cli`);
    const done = items.filter((it) => run[it.item_id]);
    if (!done.length) continue;
    const s = score(done.map((it) => replay(it, run)));
    const models = [...new Set(done.flatMap((it) => run[it.item_id].calls.map((c) => c.model)))].join(', ');
    rows.push({ name: `${v} other CLI`, scope: `prompt ${v} by another claude CLI (${models}) on ${done.length} items`, score: s, ships: passes(s) });
  }
  const nothink = await readRun('v2-nothink');
  const cold = items.filter((it) => nothink[it.item_id]);
  if (cold.length) {
    const s = score(cold.map((it) => replay(it, nothink)));
    rows.push({ name: 'v2 no thinking', scope: `Sonnet v2 replay with MAX_THINKING_TOKENS=0 on ${cold.length} items`, score: s, ships: passes(s) });
  }
  const levers: [string, string, Spec][] = [
    ['dedup', `cross-source title repeats skipped (Jaccard >= ${STORY_THRESHOLD}, shared entity, 48 h)`, { dedup: true }],
    ['policy', 'Haiku gate on sources with extract "gate" only', { gate: 'policy' }],
    ['gate', 'Haiku gate on every source', { gate: 'all' }],
    ['gate+dedup+policy', 'dedup, then the gate on "gate" sources', { dedup: true, gate: 'policy' }],
    ['all combined', 'dedup, gate on "gate" sources, gate-passed RSS items batched by 5 with v3', { dedup: true, gate: 'policy', batch: true }],
  ];
  for (const [name, scope, spec] of levers) {
    const out = planned(items, spec, ctx);
    if (out) rows.push({ name, scope, score: score(out), ships: passes(score(out)) });
  }
  const batched = items.filter((it) => it.source_kind === 'rss' && ctx.gate[it.item_id]?.extract && ctx.batch[it.item_id]);
  if (batched.length) {
    rows.push({ name: 'v2 ref (batch subset)', scope: `stored outputs on the ${batched.length} gate-passed RSS items`, score: score(batched.map(refOutcome)), ships: null });
    const out = batched.map((it) => ({ ...refOutcome(it), calls: ctx.batch[it.item_id].calls, signals: ctx.batch[it.item_id].signals }));
    rows.push({ name: 'batch', scope: `v3, up to 5 items of one source per call, on the ${batched.length} gate-passed RSS items`, score: score(out), ships: passes(score(out)) });
  }
  return rows;
}

// ---- stream: 90 s against 180 s windows

type StreamRow = { span: number; windows: number; hours: number; calls: number; perHour: number; score: Score; refRecall: { n: number; of: number }; refMajor: { n: number; of: number } };

async function streamRows(db: Db, set: EvalSet): Promise<StreamRow[]> {
  const ref = await streamRef(db, set.streams);
  const rows: StreamRow[] = [];
  for (const span of [90, 180]) {
    const run = await readRun(named(`stream${span}`));
    const w = await streamWindows(db, set.streams, span);
    if (!w.in.every((x) => run[x.key])) continue;
    // Each session is one outcome: its reference signals against every ok signal of the re-cut windows.
    const outcomes: Outcome[] = set.streams.map(({ session_id }) => ({
      key: session_id, source_id: 'stream', ref: ref.get(session_id) ?? [],
      calls: w.in.filter((x) => x.session_id === session_id).flatMap((x) => run[x.key].calls),
      signals: w.in.filter((x) => x.session_id === session_id).flatMap((x) => run[x.key].signals),
    }));
    const refs = [...ref.values()].flat();
    const ok = outcomes.flatMap((o) => o.signals.filter((s) => s.status === 'ok'));
    const hours = w.seconds / 3600;
    rows.push({
      span, windows: w.windows, hours, calls: w.in.length, perHour: w.in.length / hours, score: score(outcomes),
      refRecall: { n: refs.filter((r) => ok.some((v) => sameSignal(v, r))).length, of: refs.length },
      refMajor: { n: refs.filter((r) => r.major && ok.some((v) => sameSignal(v, r))).length, of: refs.filter((r) => r.major).length },
    });
  }
  return rows;
}

function printStream(rows: StreamRow[]) {
  for (const r of rows) {
    console.log(`stream ${r.span}s: ${r.windows} windows over ${r.hours.toFixed(2)} h, ${r.calls} triaged in = ${r.perHour.toFixed(1)} calls/h, ` +
      `$${r.score.cost.toFixed(3)} ($${(r.score.cost / r.hours).toFixed(3)}/h), ${r.score.ok} ok, ` +
      `$/ok ${r.score.costPerOk?.toFixed(4) ?? '-'}, mean ${((r.score.ms ?? 0) / 1000).toFixed(1)} s, ` +
      `live 90 s signals recalled ${pct(r.refRecall)}, major ${pct(r.refMajor)}, precision ${pct(r.score.precision)}`);
  }
}

// ---- per-source yield and the daily projection

const LIVE_MODEL = 'claude-sonnet-4-6';

// Yield per source over every stored Sonnet v2 call, and the cost per call of the model the live job runs.
async function sourceTable(db: Db, items: Loaded[], ctx: Ctx, stream: StreamRow[]) {
  const live: { source_id: string; kind: string; calls: number; ok: number; major: number; zero: number; cost: number | null }[] = (await db.query(
    `select i.source_id, min(src.kind) as kind, count(*)::int as calls,
            avg((c.usage->>'cost_usd')::float8) filter (where c.model = $1) as cost,
            sum((select count(*) from signals s where s.call_id = c.id and s.status = 'ok'))::int as ok,
            sum((select count(*) from signals s where s.call_id = c.id and s.status = 'ok' and s.major))::int as major,
            count(*) filter (where not exists (select 1 from signals s where s.call_id = c.id and s.status = 'ok'))::int as zero
     from llm_calls c join items i on i.id = c.item_id join sources src on src.id = i.source_id
     where c.step = 'extract' and c.prompt_version = 'v2' and c.model like '%sonnet%' and c.error is null
     group by 1 order by 1`,
    [LIVE_MODEL],
  )).rows;
  const vol = new Map((await db.query(
    `select source_id, count(*)::int as n from items where triage = 'in' and ingested_at > now() - interval '24 hours' group by 1`,
  )).rows.map((r) => [r.source_id, r.n as number]));
  const recent = new Set((await db.query(`select id from items where ingested_at > now() - interval '24 hours'`)).rows.map((r) => r.id));
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0);
  const sonnet = mean(live.filter((r) => r.kind === 'rss' && r.cost !== null).map((r) => r.cost!));
  const gateCalls = Object.values(ctx.gate).flatMap((r) => r.calls);
  const gateCost = mean(gateCalls.map((c) => c.cost));
  const gated = items.filter((it) => ctx.policy.get(it.source_id) === 'gate' && ctx.gate[it.item_id]);
  const pooledYes = gated.length ? gated.filter((it) => ctx.gate[it.item_id].extract).length / gated.length : 1;
  const batchCalls = Object.values(ctx.batch).flatMap((r) => r.calls);
  const batchPerItem = batchCalls.length ? mean(batchCalls.map((c) => c.cost)) : null;

  console.log(`\nper-source yield (stored Sonnet v2 calls), gate pass rate (eval set), and the daily projection at the last 24 h volume`);
  console.log(`live $/call is ${LIVE_MODEL}; gate $${gateCost.toFixed(4)}/call; batch $${batchPerItem?.toFixed(4) ?? '-'}/item; pooled gate yes ${(100 * pooledYes).toFixed(0)}%`);
  console.log('source              policy  calls  ok/call  zero%  major  $/call  gate yes   24h vol  repeats   before    after');
  let before = 0;
  let after = 0;
  let after2 = 0;
  const rows = [...new Set([...live.map((r) => r.source_id), ...vol.keys()])].sort();
  for (const id of rows) {
    const r = live.find((x) => x.source_id === id);
    const ev = items.filter((it) => it.source_id === id && ctx.gate[it.item_id]);
    const yes = ev.filter((it) => ctx.gate[it.item_id].extract).length;
    const n = vol.get(id) ?? 0;
    const repeats = [...ctx.repeats.keys()].filter((k) => recent.has(k) && ctx.repeats.get(k)!.source_id === id).length;
    const cost = r?.cost ?? sonnet;
    const isGate = ctx.policy.get(id) === 'gate';
    const yesRate = ev.length >= 5 ? yes / ev.length : pooledYes;
    const kept = n - repeats;
    const b = n * cost;
    const a = isGate ? kept * (gateCost + yesRate * cost) : kept * cost;
    const a2 = isGate && batchPerItem !== null ? kept * (gateCost + yesRate * batchPerItem) : a;
    before += b;
    after += a;
    after2 += a2;
    console.log(`${id.padEnd(19)} ${(ctx.policy.get(id) ?? '?').padEnd(7)} ${String(r?.calls ?? 0).padStart(5)}  ${r ? (r.ok / r.calls).toFixed(2).padStart(7) : '      -'}  ` +
      `${r ? `${String(Math.round((100 * r.zero) / r.calls)).padStart(4)}%` : '    -'}  ${String(r?.major ?? 0).padStart(5)}  ${cost.toFixed(4)}  ` +
      `${(ev.length ? `${yes}/${ev.length}` : '-').padStart(8)}  ${String(n).padStart(8)}  ${String(repeats).padStart(7)}  ${b.toFixed(3).padStart(7)}  ${a.toFixed(3).padStart(7)}`);
  }
  const s90 = stream.find((s) => s.span === 90);
  const s180 = stream.find((s) => s.span === 180);
  const perHour = (s?: StreamRow) => (s ? s.score.cost / s.hours : 0);
  console.log(`total: before $${before.toFixed(2)}/day, after gate+dedup $${after.toFixed(2)}/day (${(100 * (1 - after / before)).toFixed(0)}% less)` +
    (batchPerItem !== null ? `, with batching $${after2.toFixed(2)}/day (${(100 * (1 - after2 / before)).toFixed(0)}% less)` : ''));
  if (s90 && s180) console.log(`stream: $${perHour(s90).toFixed(3)}/h at 90 s, $${perHour(s180).toFixed(3)}/h at 180 s (${(100 * (1 - perHour(s180) / perHour(s90))).toFixed(0)}% less per stream hour)`);
  return { before, after, after2, gateCost, pooledYes, batchPerItem };
}

// ---- the command

export async function evalCommand(db: Db, args: string[]) {
  const [variant] = args;
  const n = args.includes('--n') ? Number(args[args.indexOf('--n') + 1]) : undefined;
  if (variant === 'set') {
    const set = await selectSet(db, 'fiber-eval-1', args.includes('--append') ? await readSet() : undefined);
    await writeSet(set);
    const by = (k: keyof EvalItem) => Object.entries(Object.groupBy(set.items, (i) => String(i[k]))).map(([g, v]) => `${g} ${v!.length}`).join(', ');
    console.log(`eval set: ${set.items.length} items\n  ${by('source_kind')}\n  ${by('source_id')}\n  ref models: ${by('ref_model')}`);
    console.log(`  streams: ${set.streams.map((s) => `${s.session_id.slice(0, 8)} until ${Math.round(s.until_t)} s`).join(', ')}`);
    return;
  }
  if (variant === 'dedup') return dedupReport(db, args.includes('--t') ? Number(args[args.indexOf('--t') + 1]) : STORY_THRESHOLD);
  const set = await readSet();
  const items = await loadItems(db, set.items);
  const take = <T>(xs: T[]) => xs.slice(0, n ?? xs.length);
  if (REPLAYS.includes(variant as ReplayVariant)) await runV2(take(items), variant as ReplayVariant);
  else if (variant === 'gate') await runGate(take(items));
  else if (variant === 'gate-unreferenced') return gateUnreferenced(db, set, await readPolicy());
  else if (variant === 'batch') {
    const gate = await readRun('gate');
    await runBatch(items.filter((it) => it.source_kind === 'rss' && gate[it.item_id]?.extract));
  } else if (variant === 'stream90' || variant === 'stream180') {
    await runStream(variant, take((await streamWindows(db, set.streams, variant === 'stream90' ? 90 : 180)).in));
  } else if (variant !== 'report') throw new Error(`unknown eval variant ${variant}: set | dedup | v2 | gate | batch | stream90 | stream180 | report`);
  const ctx = await loadCtx(db);
  const rows = await reportRows(items, ctx);
  printRows(rows);
  const stream = await streamRows(db, set);
  printStream(stream);
  const projection = await sourceTable(db, items, ctx, stream);
  await writeReport({ spent: await spent(), rows, stream, projection });
  console.log(`\neval spend: $${(await spent()).toFixed(3)} of $${BUDGET_USD}`);
}
