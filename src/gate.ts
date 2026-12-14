import { readFile } from 'node:fs/promises';
import type { Db } from './db/pool.ts';
import { runClaude, type ClaudeMeta, type RunClaude } from './llm.ts';
import { eachConcurrent } from './pipeline/concurrent.ts';
import type { ExtractInput } from './prompt.ts';

export const GATE_VERSION = 'gate-v1';
export const WIDE_GATE_VERSION = 'gate-v3';
const PROMPT = new URL('../prompts/gate/v1.md', import.meta.url);
const WIDE_PROMPT = new URL('../prompts/gate/v3.md', import.meta.url);
const BODY_CHARS = 1200;
const MAX_ATTEMPTS = 3;
export const DEFAULT_X_GATE_MIN_LIKES = 20;
export const X_GATE_MIN_CHARS = 40;

export function xGateMinLikes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FIBER_X_GATE_MIN_LIKES?.trim();
  if (!raw) return DEFAULT_X_GATE_MIN_LIKES;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_X_GATE_MIN_LIKES;
}

export const GATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['extract', 'reason'],
  properties: { extract: { type: 'boolean' }, reason: { type: 'string', maxLength: 80 } },
};

export type Gate = { extract: boolean; reason: string | null; meta: ClaudeMeta };

export function gateMessage(item: Pick<ExtractInput, 'source_id' | 'title' | 'body' | 'candidates'>): string {
  const body = item.body.length > BODY_CHARS ? `${item.body.slice(0, BODY_CHARS)}…` : item.body;
  return [
    `Source: ${item.source_id}`,
    `Title: ${item.title}`,
    `Body: ${body}`,
    `Candidate entities: ${item.candidates.map((c) => `${c.name} (${c.type})`).join(', ')}`,
  ].join('\n');
}

// A failed gate call lets the item through: the gate may only save calls, never lose an item.
export async function askGate(
  item: Pick<ExtractInput, 'source_id' | 'title' | 'body' | 'candidates'>,
  run: RunClaude = runClaude,
  { prompt = PROMPT, version = GATE_VERSION }: { prompt?: URL; version?: string } = {},
): Promise<Gate & { input: string; output: unknown; version: string }> {
  const input = gateMessage(item);
  const { output, meta } = await run({ system: await readFile(prompt, 'utf8'), schema: GATE_SCHEMA, user: input, model: 'haiku', thinking: false });
  const o = output as { extract?: unknown; reason?: unknown } | null;
  if (typeof o?.extract !== 'boolean') {
    return { extract: true, reason: null, meta: { ...meta, error: meta.error ?? 'gate output has no extract boolean' }, input, output, version };
  }
  return { extract: o.extract, reason: typeof o.reason === 'string' ? o.reason : null, meta, input, output, version };
}

// Idempotent per item: a stored decision is reused, so a crash between gate and extract does not pay twice.
export async function gateItem(
  db: Db,
  item: Pick<ExtractInput, 'source_id' | 'title' | 'body' | 'candidates'> & { id: string },
  run: RunClaude = runClaude,
  opts?: { prompt?: URL; version?: string },
): Promise<Gate & { called: boolean }> {
  const version = opts?.version ?? GATE_VERSION;
  const prior = (await db.query(
    `select output, model from llm_calls where item_id = $1 and step = 'gate' and prompt_version = $2 and error is null
     order by id desc limit 1`,
    [item.id, version],
  )).rows[0];
  if (prior) {
    return { extract: prior.output.extract, reason: prior.output.reason, called: false, meta: { model: prior.model, duration_ms: null, usage: null, cost_usd: 0, error: null } };
  }
  const g = await askGate(item, run, opts);
  await db.query(
    `insert into llm_calls (item_id, subject_kind, subject_id, step, prompt_version, model, input, output, error, duration_ms, usage)
     values ($1, 'item', $1, 'gate', $2, $3, $4, $5, $6, $7, $8)`,
    [item.id, g.version, g.meta.model, g.input, g.output === null ? null : JSON.stringify(g.output), g.meta.error,
     g.meta.duration_ms, g.meta.usage && { ...g.meta.usage, cost_usd: g.meta.cost_usd }],
  );
  return { extract: g.extract, reason: g.reason, meta: g.meta, called: true };
}

export async function gateUntriaged(
  db: Db,
  opts: { limit?: number | null; maxAgeDays?: number | null; run?: RunClaude; concurrency?: number; xMinLikes?: number } = {},
): Promise<{ checked: number; admitted: number; cost_usd: number }> {
  const { limit = null, maxAgeDays = 7, run = runClaude, concurrency = 4, xMinLikes = xGateMinLikes() } = opts;
  const { rows } = await db.query<{ id: string; source_id: string; title: string; body: string }>(
    `select i.id, i.source_id, i.title, i.body
     from items i
     join sources s on s.id = i.source_id
     where i.triage = 'out'
       and i.story_of is null
       and (
         s.kind in ('rss', 'coingecko')
         or (
           s.kind = 'x'
           and length(btrim(i.body)) >= ${X_GATE_MIN_CHARS}
           and (
             coalesce(i.likes, 0) >= $5
             or exists (
               select 1 from x_accounts xa
               where xa.handle = i.x_handle and xa.origin in ('seed', 'owner') and xa.status <> 'removed'
             )
           )
         )
       )
       and i.published_at is not null
       and ($2::int is null or i.published_at > now() - make_interval(days => $2::int))
       and not exists (
         select 1 from llm_calls c
         where c.item_id = i.id and c.step = 'gate' and c.prompt_version = $1 and c.error is null
       )
       and (
         select count(*) from llm_calls c
         where c.item_id = i.id and c.step = 'gate' and c.prompt_version = $1 and c.error is not null
       ) < $3
     order by case when s.kind = 'x' then 0 else 1 end, i.published_at desc, i.id desc
     limit $4`,
    [WIDE_GATE_VERSION, maxAgeDays, MAX_ATTEMPTS, limit, xMinLikes],
  );
  let checked = 0;
  let admitted = 0;
  let cost_usd = 0;
  await eachConcurrent(rows, concurrency, async (item) => {
    const g = await gateItem(db, { ...item, candidates: [] }, run, { prompt: WIDE_PROMPT, version: WIDE_GATE_VERSION });
    checked++;
    cost_usd += g.meta.cost_usd ?? 0;
    // Unlike gate-v1 (which fails open on matched items), a failed wide-gate call leaves the unmatched item out so it can retry.
    if (!g.meta.error && g.extract) {
      await db.query(`update items set triage = 'in' where id = $1`, [item.id]);
      admitted++;
    }
  });
  return { checked, admitted, cost_usd };
}
