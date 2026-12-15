import type pg from 'pg';
import { runAgent, type Agent, type Prompt, type Subject } from './agent.ts';
import type { Db } from './db/pool.ts';
import type { Model, RunClaude } from './llm.ts';

export type Budget = { turns: number; fetches: number; costUsd: number };
export type Spent = Budget;
export type TurnAction = { note: string; tool: string; args: Record<string, string> };
type Definition = { name: string; description: string; args: readonly string[] };
export type Tool<Session> = Definition & { fetches?: number; execute: (session: Session, args: Record<string, string>) => Promise<string> };
export type Final<Session, Done> = Definition & { commit: (tx: pg.PoolClient, callId: string, session: Session, args: Record<string, string>) => Promise<{ done: Done } | { rejected: string }> };
export type Step = { action: TurnAction; observation: string; fetches?: number };
export type LoopSpec<Session, Done> = {
  id: string; prompt: Prompt; subject: Subject; dossier: string; attempt: string;
  tools: readonly Tool<Session>[]; finals: readonly Final<Session, Done>[];
  budget: Budget; model?: Model; thinking?: boolean;
};
export type LoopResult<Done> = ({ kind: 'done'; value: Done } | { kind: 'error'; error: string } | { kind: 'exhausted' }) & { spent: Spent; steps: Step[]; callId: string | null };

export function spend(budget: Budget, spent: Spent, delta: Partial<Spent>): { spent: Spent; remaining: Budget } {
  const next = { turns: spent.turns + (delta.turns ?? 0), fetches: spent.fetches + (delta.fetches ?? 0), costUsd: spent.costUsd + (delta.costUsd ?? 0) };
  return { spent: next, remaining: { turns: Math.max(0, budget.turns - next.turns), fetches: Math.max(0, budget.fetches - next.fetches), costUsd: Math.max(0, budget.costUsd - next.costUsd) } };
}

export function turnSchema(tools: readonly Definition[], finals: readonly Definition[], finalsOnly = false): object {
  const choices = [...(finalsOnly ? [] : tools), ...finals];
  const fields = [...new Set(choices.flatMap((t) => [...t.args]))];
  return {
    type: 'object', additionalProperties: false, required: ['note', 'tool', 'args'],
    properties: {
      note: { type: 'string' }, tool: { type: 'string', enum: choices.map((t) => t.name) },
      args: { type: 'object', additionalProperties: false, required: fields, properties: Object.fromEntries(fields.map((key) => [key, { type: ['string', 'null'] }])) },
    },
  };
}

export const toolCatalogText = (tools: readonly Definition[], finals: readonly Definition[]) =>
  [...tools, ...finals].map((t) => `${t.name}(${t.args.join(', ')}): ${t.description}`).join('\n');

export function renderTranscript(dossier: string, steps: readonly Step[], remainingBudget: Budget): string {
  const budgetNote = remainingBudget.fetches === 0 ? ' (no fetches remaining: choose a final action)' : '';
  return `${dossier}\n\nRemaining budget: ${JSON.stringify(remainingBudget)}${budgetNote}\n${steps.map((s) => `${JSON.stringify(s.action)}\n${s.observation.slice(0, 1500)}`).join('\n\n')}`;
}

export function parseTurn(output: unknown, allowedNames: readonly string[]): TurnAction {
  if (!output || typeof output !== 'object' || !('tool' in output) || typeof output.tool !== 'string' || !allowedNames.includes(output.tool) || !('note' in output) || typeof output.note !== 'string' || !('args' in output) || !output.args || typeof output.args !== 'object' || Array.isArray(output.args)) throw new Error('invalid turn');
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(output.args)) {
    if (value === null) continue;
    if (typeof value !== 'string' || !value.trim()) throw new Error(`invalid argument ${key}`);
    args[key] = value.trim();
  }
  return { note: output.note, tool: output.tool, args };
}

export async function runToolLoop<Session, Done>(db: Db, spec: LoopSpec<Session, Done>, session: Session, run: RunClaude, initialSteps: readonly Step[] = []): Promise<LoopResult<Done>> {
  const steps = [...initialSteps];
  let spent: Spent = { turns: 0, fetches: steps.reduce((n, s) => n + (s.fetches ?? 0), 0), costUsd: 0 };
  let callId: string | null = null;
  // Keep the system prompt invariant across turns so the cached prefix is reused even as remaining fetches drop.
  const staticPrompt: Prompt = { ...spec.prompt, body: `${spec.prompt.body}\n\n${toolCatalogText(spec.tools, spec.finals)}\nReturn one tool choice. Set unused args to null.` };
  while (spent.turns < spec.budget.turns && spent.costUsd < spec.budget.costUsd) {
    const remaining = spend(spec.budget, spent, {}).remaining;
    const tools = remaining.fetches === 0 ? [] : spec.tools.filter((t) => (t.fetches ?? 1) <= remaining.fetches);
    const allowed = [...tools, ...spec.finals];
    const agent: Agent<null, TurnAction, { action: TurnAction; final: { done: Done } | { rejected: string } | null }> = {
      id: spec.id, prompt: staticPrompt,
      model: spec.model, thinking: spec.thinking,
      schema: () => turnSchema(tools, spec.finals, remaining.fetches === 0),
      message: () => renderTranscript(spec.dossier, steps, remaining),
      parse: (output) => {
        const action = parseTurn(output, allowed.map((t) => t.name));
        const definition = allowed.find((t) => t.name === action.tool)!;
        for (const key of definition.args) if (!action.args[key]) throw new Error(`missing argument ${key}`);
        return action;
      },
      trace: () => ({ attempt: spec.attempt, turn: spent.turns + 1, spent: { ...spent } }),
      store: async (tx, id, _input, action) => {
        const final = spec.finals.find((f) => f.name === action.tool);
        return { action, final: final ? await final.commit(tx, id, session, action.args) : null };
      },
    };
    const result = await runAgent(db, agent, spec.subject, null, run);
    callId = result.callId;
    spent = spend(spec.budget, spent, { turns: 1, costUsd: result.meta.cost_usd ?? 0 }).spent;
    if (result.error || !result.result) return { kind: 'error', error: result.error ?? 'missing turn', spent, steps, callId };
    const { action, final } = result.result;
    if (final && 'done' in final) return { kind: 'done', value: final.done, spent, steps, callId };
    if (final && 'rejected' in final) { steps.push({ action, observation: `rejected: ${final.rejected}` }); continue; }
    const tool = tools.find((t) => t.name === action.tool)!;
    if (spent.turns >= spec.budget.turns || spent.costUsd >= spec.budget.costUsd) break;
    spent = spend(spec.budget, spent, { fetches: tool.fetches ?? 1 }).spent;
    let observation: string;
    try { observation = await tool.execute(session, action.args); }
    catch (err) { observation = `error: ${err instanceof Error ? err.message : String(err)}`; }
    steps.push({ action, observation, fetches: tool.fetches ?? 1 });
  }
  return { kind: 'exhausted', spent, steps, callId };
}
