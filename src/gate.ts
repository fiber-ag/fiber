import { readFile } from 'node:fs/promises';
import type { Db } from './db/pool.ts';
import { runClaude, type ClaudeMeta, type RunClaude } from './llm.ts';
import type { ExtractInput } from './prompt.ts';

export const GATE_VERSION = 'gate-v1';
const PROMPT = new URL('../prompts/gate/v1.md', import.meta.url);
const BODY_CHARS = 1200;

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
export async function askGate(item: Pick<ExtractInput, 'source_id' | 'title' | 'body' | 'candidates'>, run: RunClaude = runClaude): Promise<Gate & { input: string; output: unknown }> {
  const input = gateMessage(item);
  const { output, meta } = await run({ system: await readFile(PROMPT, 'utf8'), schema: GATE_SCHEMA, user: input, model: 'haiku', thinking: false });
  const o = output as { extract?: unknown; reason?: unknown } | null;
  if (typeof o?.extract !== 'boolean') return { extract: true, reason: null, meta: { ...meta, error: meta.error ?? 'gate output has no extract boolean' }, input, output };
  return { extract: o.extract, reason: typeof o.reason === 'string' ? o.reason : null, meta, input, output };
}

// Idempotent per item: a stored decision is reused, so a crash between gate and extract does not pay twice.
export async function gateItem(db: Db, item: Pick<ExtractInput, 'source_id' | 'title' | 'body' | 'candidates'> & { id: string }, run: RunClaude = runClaude): Promise<Gate & { called: boolean }> {
  const prior = (await db.query(
    `select output, model from llm_calls where item_id = $1 and step = 'gate' and prompt_version = $2 and error is null
     order by id desc limit 1`,
    [item.id, GATE_VERSION],
  )).rows[0];
  if (prior) {
    return { extract: prior.output.extract, reason: prior.output.reason, called: false, meta: { model: prior.model, duration_ms: null, usage: null, cost_usd: 0, error: null } };
  }
  const g = await askGate(item, run);
  await db.query(
    `insert into llm_calls (item_id, step, prompt_version, model, input, output, error, duration_ms, usage)
     values ($1, 'gate', $2, $3, $4, $5, $6, $7, $8)`,
    [item.id, GATE_VERSION, g.meta.model, g.input, g.output === null ? null : JSON.stringify(g.output), g.meta.error,
     g.meta.duration_ms, g.meta.usage && { ...g.meta.usage, cost_usd: g.meta.cost_usd }],
  );
  return { extract: g.extract, reason: g.reason, meta: g.meta, called: true };
}
