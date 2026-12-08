import type { Db } from '../db/pool.ts';

export type ToolContext = {
  db?: Db;
  fetch?: typeof globalThis.fetch;
};

export type AgentTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  plan?: 'free' | 'pro';
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
};

export type ToolCallRecord = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  output?: unknown;
  error?: string;
  duration_ms: number;
};

export type ToolExecutionResult =
  | { ok: true; data: unknown }
  | { ok: false; error: string };

export function toAnthropicTools(tools: readonly AgentTool[]) {
  return tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
}

export function toMcpTools(tools: readonly AgentTool[]) {
  return tools.map(({ name, description, input_schema }) => ({ name, description, inputSchema: input_schema }));
}

export async function executeToolCall(
  tools: readonly AgentTool[],
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
  id = '',
): Promise<{ result: ToolExecutionResult; record: ToolCallRecord }> {
  const started = Date.now();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const tool = byName.get(name);
  if (!tool) {
    const error = `Unknown tool: ${name}`;
    return {
      result: { ok: false, error },
      record: { id, name, input, error, duration_ms: Date.now() - started },
    };
  }
  try {
    const data = await tool.execute(input, ctx);
    return {
      result: { ok: true, data },
      record: { id, name, input, output: data, duration_ms: Date.now() - started },
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      result: { ok: false, error },
      record: { id, name, input, error, duration_ms: Date.now() - started },
    };
  }
}
