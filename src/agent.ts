import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import { transaction, type Db } from './db/pool.ts';
import { runClaude, type ClaudeMeta, type Model, type RunClaude } from './llm.ts';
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
  const body = raw.replace(/\{\{(\w+)\}\}/g, (m, k: string) => {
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
export async function runAgent<In, Out, Result>(
  db: Db, agent: Agent<In, Out, Result>, subject: Subject, input: In, run: RunClaude = runClaude,
): Promise<AgentRun<Result>> {
  const user = agent.message(input);
  const context = agent.trace?.(input) ?? null;
  const tools = typeof agent.tools === 'function' ? agent.tools(input) : agent.tools;
  const { output, meta } = await run({
    system: agent.prompt.body,
    schema: agent.schema(input),
    user,
    model: agent.model,
    thinking: agent.thinking,
    ...(tools?.length ? { tools, toolContext: { db }, maxToolTurns: agent.maxToolTurns } : {}),
    ...(agent.webSearch ? { webSearch: true } : {}),
  });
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
