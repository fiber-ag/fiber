import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { runAgent, type Subject } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';
import { parseArguments, type ArgumentsDraft, type EpisodeInput } from './arguments.ts';
import { mergeArguments } from './merge.ts';
import { CRITERIA, REVIEW_PROMPT, passes, reviewClaims, scoreReviews, type Criterion, type ScoreRow } from './review.ts';
import { argumentsAgent, loadEpisodeInput, MAX_ATTEMPTS } from './run.ts';

// Each stage keeps a frozen eval set in eval/sets/<stage>.json, so a run never depends on what the live database holds.
// A stage plugs in with a set file and an entry in STAGE_EVALS; the summary of every run lands in eval_runs.
const SETS = new URL('../../eval/sets/', import.meta.url);

// A person's verdict on one reference claim. `by` stays 'model' until a person has checked it; only checked labels count.
export type Label = Partial<Record<Criterion, boolean>> & { by: string; note?: string };
export type ArgumentsExample = { key: string; input: EpisodeInput; reference: ArgumentsDraft; ref_call_id: string; labels: Record<string, Label> };
export type EvalSet<E> = { stage: string; created_at: string; examples: E[] };

const DATES = new Set(['published_at', 'said_at']);

export async function readSet<E>(stage: string, dir: URL = SETS): Promise<{ set: EvalSet<E>; hash: string }> {
  const raw = await readFile(new URL(`${stage}.json`, dir), 'utf8');
  const set = JSON.parse(raw, (k, v) => (DATES.has(k) && typeof v === 'string' ? new Date(v) : v));
  return { set, hash: createHash('sha256').update(raw).digest('hex').slice(0, 12) };
}

export async function writeSet<E>(stage: string, set: EvalSet<E>, dir: URL = SETS): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(new URL(`${stage}.json`, dir), JSON.stringify(set, null, 1) + '\n');
}

const labelOf = ({ key: _, note, ...v }: { key: string; note: string } & Record<Criterion, boolean>): Label => ({ ...v, ...(note ? { note } : {}), by: 'model' });

// Freezes the newest episodes that have a successful production v1 arguments call, with that call's draft as the
// reference, and seeds labels from the review agent for a person to correct. The set only grows; labels are kept.
export async function seedArgumentsSet(db: Db, { n = 25, run, judge = REVIEW_PROMPT, dir = SETS }: { n?: number; run?: RunClaude; judge?: string; dir?: URL } = {}): Promise<EvalSet<ArgumentsExample>> {
  // Only a missing file starts a new set; a broken one throws, so people's labels are never overwritten.
  const set: EvalSet<ArgumentsExample> = await readSet<ArgumentsExample>('arguments', dir).then((r) => r.set, (err) => {
    if (err.code !== 'ENOENT') throw err;
    return { stage: 'arguments', created_at: new Date().toISOString(), examples: [] };
  });
  const have = new Set(set.examples.map((e) => e.key));
  const calls = (await db.query(
    `select * from (select distinct on (subject_id) id::text, subject_id, output from llm_calls
       where step = 'arguments' and subject_kind = 'episode' and prompt_version = 'v1' and error is null order by subject_id, id desc) x
     order by id::bigint desc`)).rows;
  for (const c of calls) {
    if (set.examples.length >= n) break;
    const key = `e${c.subject_id}`;
    if (have.has(key)) continue;
    set.examples.push({ key, input: await loadEpisodeInput(db, c.subject_id), reference: parseArguments(c.output), ref_call_id: c.id, labels: {} });
  }
  for (const ex of set.examples) {
    if (Object.keys(ex.labels).length) continue;
    const r = await reviewClaims(db, { kind: 'eval', id: `review:${ex.key}` }, ex.input, ex.reference, { version: judge, run });
    if (r.error) console.log(`review-set ${ex.key}: ${r.error}`);
    ex.labels = Object.fromEntries((r.row.verdicts ?? []).map((v) => [v.key, labelOf(v)]));
  }
  await writeSet('arguments', set, dir);
  return set;
}

export type EvalResult = { stage: string; prompt_version: string; judge_version: string | null; set_hash: string; n: number; scores: Record<string, number>; cost_usd: number; calls: number };
export type EvalOpts = { version: string; judge?: string; run?: RunClaude; dir?: URL };

async function storeRun(db: Db, r: EvalResult): Promise<EvalResult> {
  await db.query(
    'insert into eval_runs (stage, prompt_version, judge_version, set_hash, n, scores, cost_usd) values ($1, $2, $3, $4, $5, $6, $7)',
    [r.stage, r.prompt_version, r.judge_version, r.set_hash, r.n, r.scores, r.cost_usd]);
  return r;
}

// The production arguments agent with a store that writes nothing to the graph: it only records what the checks drop.
async function evalArgumentsAgent(version: string) {
  const agent = await argumentsAgent(version);
  return {
    ...agent,
    store: async (tx: Parameters<typeof agent.store>[0], callId: string, input: EpisodeInput, draft: ArgumentsDraft) => {
      const { claims, dropped } = mergeArguments(draft, input);
      await tx.query('update llm_calls set dropped = $1 where id = $2', [dropped, callId]);
      return { filed: claims.length, links: 0, dropped };
    },
  };
}

// Scores one arguments prompt version on the set: each example's call (reused when one already succeeded at this
// version) is merged and reviewed by the judge. cost_usd is what this run spent; cached calls cost nothing again.
export async function evalArguments(db: Db, { version, judge = REVIEW_PROMPT, run, dir }: EvalOpts): Promise<EvalResult> {
  const { set, hash } = await readSet<ArgumentsExample>('arguments', dir);
  const agent = await evalArgumentsAgent(version);
  const rows: ScoreRow[] = [];
  let calls = 0;
  let cost = 0;
  for (const ex of set.examples) {
    const subject: Subject = { kind: 'eval', id: `arguments:${ex.key}` };
    const prior = async () => (await db.query(
      `select id::text, output, error from llm_calls where step = 'arguments' and subject_kind = 'eval' and subject_id = $1 and prompt_version = $2 order by id`,
      [subject.id, version])).rows;
    let tries = await prior();
    if (!tries.some((t) => t.error === null) && tries.length < MAX_ATTEMPTS) {
      const r = await runAgent(db, agent, subject, ex.input, run);
      calls++;
      cost += r.meta.cost_usd ?? 0;
      tries = await prior();
    }
    const call = tries.find((t) => t.error === null);
    if (!call) {
      console.log(`eval ${ex.key}: ${tries.at(-1)?.error}`);
      rows.push({ drafted: 0, filed: 0, dropped: 0, verdicts: null, error: true });
      continue;
    }
    // Keyed as eval work too, so production review counts never include it.
    const r = await reviewClaims(db, { kind: 'eval', id: `arguments-call:${call.id}` }, ex.input, parseArguments(call.output), { version: judge, run });
    if (r.called) calls++;
    cost += r.cost_usd;
    if (r.error) console.log(`eval ${ex.key} review: ${r.error}`);
    rows.push(r.row);
  }
  return storeRun(db, { stage: 'arguments', prompt_version: version, judge_version: judge, set_hash: hash, n: set.examples.length, scores: scoreReviews(rows), cost_usd: cost, calls });
}

const rate = (k: number, n: number) => (n ? Math.round((k / n) * 1000) / 1000 : 0);

// How far the review prompt agrees with people, on the reference claims a person has labeled.
export async function evalReview(db: Db, { version, run, dir }: EvalOpts): Promise<EvalResult> {
  const { set, hash } = await readSet<ArgumentsExample>('arguments', dir);
  const pairs: [Partial<Record<Criterion, boolean>>, Label][] = [];
  let calls = 0;
  let cost = 0;
  let errors = 0;
  for (const ex of set.examples) {
    const r = await reviewClaims(db, { kind: 'eval', id: `review:${ex.key}` }, ex.input, ex.reference, { version, run });
    if (r.called) calls++;
    cost += r.cost_usd;
    if (r.error) errors++;
    for (const v of r.row.verdicts ?? []) {
      const l = ex.labels[v.key];
      if (l && l.by !== 'model') pairs.push([v, l]);
    }
  }
  const scores = {
    labeled: pairs.length,
    // Compared only on what the person labeled: a label set from before a criterion existed does not count against the judge.
    agree: rate(pairs.filter(([v, l]) => CRITERIA.every((c) => l[c] === undefined || v[c] === l[c])).length, pairs.length),
    false_pass: pairs.filter(([v, l]) => passes(v) && !passes(l)).length,
    false_fail: pairs.filter(([v, l]) => !passes(v) && passes(l)).length,
    errors,
    ...Object.fromEntries(CRITERIA.flatMap((c) => {
      const labeled = pairs.filter(([, l]) => l[c] !== undefined);
      return labeled.length ? [[c, rate(labeled.filter(([v, l]) => v[c] === l[c]).length, labeled.length)]] : [];
    })),
  };
  return storeRun(db, { stage: 'review', prompt_version: version, judge_version: null, set_hash: hash, n: set.examples.length, scores, cost_usd: cost, calls });
}

// Stages 2 (noise) and 3 (resolve) add their entry here with their own set file; theirs can score by code against labels.
export const STAGE_EVALS: Record<string, (db: Db, opts: EvalOpts) => Promise<EvalResult>> = { arguments: evalArguments, review: evalReview };
