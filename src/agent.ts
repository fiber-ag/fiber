import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import { transaction, type Db } from './db/pool.ts';
import { runClaude, type ClaudeMeta, type ClaudeRequest, type ClaudeResult, type Model, type RunClaude } from './llm.ts';
import type { AgentTool } from './tools/types.ts';

export type Prompt = { version: string; body: string };

// The one shape every model-calling agent fills in. `id` is the `step` of its llm_calls rows, so a call always names
// the agent and prompt version behind it. The agent decides what to ask and what an answer writes; `runAgent` owns
// the call, the audit row and the transaction.
export type Agent<In, Out, Result> = {
  id: string;
  prompt: Prompt;
  model?: Model;
  thinking?: boolean;
  schema: (input: In) => object;
  message: (input: In) => string;
  // Throws when the answer is not the shape `store` needs; the message is stored as the call's error.
  parse: (output: unknown) => Out;
  // Runs in the same transaction as the call's row: both are stored or neither.
  store: (tx: pg.PoolClient, callId: string, input: In, output: Out) => Promise<Result>;
  // What went into the call besides the prompt (lesson and graph row ids), stored as llm_calls.context.
  trace?: (input: In) => object | null;
  tools?: readonly AgentTool[] | ((input: In) => readonly AgentTool[]);
  maxToolTurns?: number;
  // Lets the model search the web (see ClaudeRequest.webSearch).
  webSearch?: boolean;
};

export async function loadPrompt(dir: string, version: string, vars: Record<string, string> = {}): Promise<Prompt> {
  const raw = await readFile(new URL(`../prompts/${dir}/${version}.md`, import.meta.url), 'utf8');
  const includeMatches = [...raw.matchAll(/\{\{>\s*([\w-]+)\s*\}\}/g)];
  let expanded = raw;
  if (includeMatches.length) {
    const names = [...new Set(includeMatches.map((m) => m[1]))];
    const partials = new Map(await Promise.all(names.map(async (name) => [
      name,
      (await readFile(new URL(`../prompts/_shared/${name}.md`, import.meta.url), 'utf8')).trimEnd(),
    ] as const)));
    expanded = raw.replace(/\{\{>\s*([\w-]+)\s*\}\}/g, (_m, name: string) => partials.get(name)!);
  }
  const body = expanded.replace(/\{\{(\w+)\}\}/g, (m, k: string) => {
    if (!(k in vars)) throw new Error(`prompts/${dir}/${version}.md: no value for {{${k}}}`);
    return vars[k];
  });
  return { version, body };
}

// What a call was about. `itemId` is set only for subjects that are one item, so item-keyed queries still find them.
export type Subject = { kind: 'item' | 'episode' | 'span' | 'pair' | 'window' | 'claim' | 'call' | 'eval' | 'entity' | 'story'; id: string; itemId?: string | null };

const insertCall = (tx: pg.PoolClient | Db, agent: Agent<any, any, any>, subject: Subject, user: string, context: object | null, output: unknown, meta: ClaudeMeta, error: string | null) =>
  tx.query(
    `insert into llm_calls (item_id, subject_kind, subject_id, step, prompt_version, model, input, context, output, error, duration_ms, usage)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [subject.itemId ?? null, subject.kind, subject.id, agent.id, agent.prompt.version, meta.model, user, context, output === null ? null : JSON.stringify(output), error, meta.duration_ms,
     meta.usage && { ...meta.usage, cost_usd: meta.cost_usd }],
  ).then((r) => r.rows[0].id as string);

export type AgentRun<Result> = { callId: string; error: string | null; result: Result | null; meta: ClaudeMeta };

// Every call leaves exactly one llm_calls row, failed or not, so a pending-work query can retry failures and cap them.
const MODELS: readonly Model[] = ['sonnet', 'haiku'];

function envModel(name: string, env: NodeJS.ProcessEnv): Model | null {
  const v = env[name];
  if (v === undefined || v === '') return null;
  if (!MODELS.includes(v as Model)) throw new Error(`unknown model ${v} in ${name}`);
  return v as Model;
}
const envName = (prefix: string, id: string) => `${prefix}_${id.toUpperCase().replace(/-/g, '_')}`;

// FIBER_MODEL_<STEP> swaps a step's model without a code change, e.g. FIBER_MODEL_STORY_BRIEF=haiku.
export const stepModel = (id: string, fallback: Model | undefined, env: NodeJS.ProcessEnv = process.env): Model | undefined =>
  envModel(envName('FIBER_MODEL', id), env) ?? fallback;

// FIBER_SHADOW_<STEP> runs a second model on every call of a step, to compare answers on prod traffic (scripts/shadow-report.ts).
export const shadowModel = (id: string, env: NodeJS.ProcessEnv = process.env): Model | null => envModel(envName('FIBER_SHADOW', id), env);

// The shadow row has a step of its own ("<step>:shadow"), so no pending-work or retry query ever counts it, and it never stores.
async function logShadow(db: Db, agent: Agent<any, any, any>, subject: Subject, user: string, model: Model, settled: PromiseSettledResult<ClaudeResult>, mainId: string) {
  let output: unknown = null;
  let meta: ClaudeMeta;
  if (settled.status === 'rejected') {
    const err = settled.reason as Error & { meta?: ClaudeMeta };
    meta = { ...(err.meta ?? { model, duration_ms: null, usage: null, cost_usd: null }), error: err.message };
  } else {
    ({ output, meta } = settled.value);
    if (!meta.error) {
      try { agent.parse(output); } catch (err) { meta = { ...meta, error: `bad answer: ${(err as Error).message}` }; }
    }
  }
  try {
    await insertCall(db, { ...agent, id: `${agent.id}:shadow` }, subject, user, { shadow_of: mainId }, output, meta, meta.error);
  } catch (err) {
    console.error(`shadow ${agent.id}: ${(err as Error).message}`);
  }
}

export async function runAgent<In, Out, Result>(
  db: Db, agent: Agent<In, Out, Result>, subject: Subject, input: In, run: RunClaude = runClaude,
): Promise<AgentRun<Result>> {
  const user = agent.message(input);
  const tools = typeof agent.tools === 'function' ? agent.tools(input) : agent.tools;
  const req: ClaudeRequest = {
    system: agent.prompt.body,
    schema: agent.schema(input),
    user,
    model: stepModel(agent.id, agent.model),
    thinking: agent.thinking,
    ...(tools?.length ? { tools, toolContext: { db }, maxToolTurns: agent.maxToolTurns } : {}),
    ...(agent.webSearch ? { webSearch: true } : {}),
  };
  let shadow: Model | null = null;
  try {
    shadow = shadowModel(agent.id);
  } catch (err) {
    console.error(`shadow ${agent.id} skipped: ${(err as Error).message}`);
  }
  const shadowRun = shadow ? Promise.allSettled([run({ ...req, model: shadow })]).then(([s]) => s) : null;
  const main = await runMain(db, agent, subject, input, user, req, run);
  // The trial never holds up the step: it is logged whenever it settles, after the main call has returned.
  if (shadow && shadowRun) {
    const logged = shadowRun.then((s) => logShadow(db, agent, subject, user, shadow, s, main.callId));
    pendingShadows.add(logged);
    void logged.finally(() => pendingShadows.delete(logged));
  }
  return main;
}

const pendingShadows = new Set<Promise<void>>();
export const shadowsSettled = async (): Promise<void> => {
  while (pendingShadows.size) await Promise.all(pendingShadows);
};

async function runMain<In, Out, Result>(
  db: Db, agent: Agent<In, Out, Result>, subject: Subject, input: In, user: string, req: ClaudeRequest, run: RunClaude,
): Promise<AgentRun<Result>> {
  const context = agent.trace?.(input) ?? null;
  const { output, meta } = await run(req);
  const callContext = meta.tool_calls?.length ? { ...(context ?? {}), tool_calls: meta.tool_calls } : context;
  let parsed: Out | null = null;
  let error = meta.error;
  if (!error) {
    try {
      parsed = agent.parse(output);
    } catch (err) {
      error = `bad answer: ${(err as Error).message}`;
    }
  }
  if (error) return { callId: await insertCall(db, agent, subject, user, callContext, output, meta, error), error, result: null, meta };
  try {
    return await transaction(db, async (tx) => {
      const callId = await insertCall(tx, agent, subject, user, callContext, output, meta, null);
      return { callId, error: null, result: await agent.store(tx, callId, input, parsed!), meta };
    });
  } catch (err) {
    error = `store failed: ${(err as Error).message}`;
    return { callId: await insertCall(db, agent, subject, user, callContext, output, meta, error), error, result: null, meta };
  }
}
