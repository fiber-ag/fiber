import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { executeToolCall, toMcpTools, type AgentTool, type ToolContext } from './types.ts';

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export async function handleMcpMessage(
  msg: unknown,
  tools: readonly AgentTool[],
  ctx: ToolContext,
): Promise<Record<string, unknown> | null> {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const req = msg as JsonRpcRequest;
  // Notifications (including notifications/initialized) carry no id and expect no reply.
  if (req.id === undefined || req.method === 'notifications/initialized') {
    return null;
  }

  switch (req.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'fiber-tools', version: '1.0.0' },
        },
      };
    case 'ping':
      return { jsonrpc: '2.0', id: req.id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id: req.id, result: { tools: toMcpTools(tools) } };
    case 'tools/call': {
      const params = req.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const rawArgs = params.arguments;
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
      const { result } = await executeToolCall(tools, name, args, ctx);
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: result.ok ? JSON.stringify(result.data) : result.error }],
          isError: !result.ok,
        },
      };
    }
    default:
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` },
      };
  }
}

export async function serveMcpStdio(tools: readonly AgentTool[], ctx: ToolContext = {}): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(`mcp parse error: ${(err as Error).message}\n`);
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
      continue;
    }
    try {
      const response = await handleMcpMessage(parsed, tools, ctx);
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    } catch (err) {
      process.stderr.write(`mcp handler error: ${(err as Error).message}\n`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Not './index.ts': it re-exports this module, and awaiting it from here deadlocks the entry point.
  const allTools = [
    ...(await import('./coingecko.ts')).coingeckoTools,
    ...(await import('./wiki.ts')).wikiTools,
    ...(await import('./web.ts')).webTools,
  ];
  const filter = process.env.FIBER_MCP_TOOLS?.split(',').map((s) => s.trim()).filter(Boolean);
  const selected = filter?.length ? allTools.filter((t) => filter.includes(t.name)) : allTools;
  const db = process.env.DATABASE_URL ? (await import('../db/pool.ts')).makePool() : undefined;
  try {
    await serveMcpStdio(selected, db ? { db } : {});
  } finally {
    await db?.end();
  }
}
