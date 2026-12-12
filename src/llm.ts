import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executeToolCall, toAnthropicTools, type AgentTool, type ToolCallRecord, type ToolContext } from './tools/types.ts';

export const MODEL = 'sonnet';
export type Model = 'sonnet' | 'haiku';
// A batch of five items with thinking can take over two minutes.
const TIMEOUT_MS = 240_000;

// thinking: false runs the model without extended thinking (MAX_THINKING_TOKENS=0); left out, the CLI default applies.
export type ClaudeRequest = {
  system: string;
  schema: object;
  user: string;
  model?: Model;
  thinking?: boolean;
  tools?: readonly AgentTool[];
  toolContext?: ToolContext;
  maxToolTurns?: number;
  // The model may search the web: the CLI's WebSearch tool, or the API's server-side web search.
  webSearch?: boolean;
};
export type ClaudeMeta = {
  model: string;
  duration_ms: number | null;
  usage: Record<string, number> | null;
  cost_usd: number | null;
  error: string | null;
  tool_calls?: ToolCallRecord[];
};
export type ClaudeResult = { output: unknown; meta: ClaudeMeta };
export type RunClaude = (req: ClaudeRequest) => Promise<ClaudeResult>;

// A Claude OAuth token (`claude setup-token`) is not an API key: the Messages API rejects it as x-api-key.
export const isOauthToken = (key: string | undefined) => !!key?.startsWith('sk-ant-oat');

export function childEnv(env: NodeJS.ProcessEnv = process.env, thinking?: boolean): NodeJS.ProcessEnv {
  // With ANTHROPIC_API_KEY set the CLI prefers it over the OAuth token and fails 401.
  const { ANTHROPIC_API_KEY: key, ...rest } = env;
  // An OAuth token put in ANTHROPIC_API_KEY goes to the CLI where it works, unless one is already set.
  if (isOauthToken(key) && !rest.CLAUDE_CODE_OAUTH_TOKEN) rest.CLAUDE_CODE_OAUTH_TOKEN = key;
  // The CLI caches the whole prompt up to its end, so every call writes its own message to the cache. Under OAuth
  // that write defaults to the 1 h TTL (2x input price); the 5 min one is 1.25x, and calls of a step run seconds apart.
  // The machine's CLAUDE.md files and auto-memory are not part of any prompt here.
  Object.assign(rest, { FORCE_PROMPT_CACHING_5M: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  return thinking === false ? { ...rest, MAX_THINKING_TOKENS: '0' } : rest;
}

function exec(args: string[], input: string, thinking?: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { env: childEnv(process.env, thinking), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`claude killed by ${signal} after ${TIMEOUT_MS} ms`));
      else if (code !== 0 && !stdout) reject(new Error(`claude exited ${code}: ${stderr.trim().slice(0, 500)}`));
      else resolve(stdout);
    });
  });
}

export function buildCliArgs({ system, schema, model = MODEL, tools, webSearch }: ClaudeRequest): string[] {
  const mcpArgs: string[] = [];
  const allowed: string[] = [];
  if (tools?.length) {
    const env: Record<string, string> = {
      FIBER_MCP_TOOLS: tools.map((t) => t.name).join(','),
      ...(process.env.COINGECKO_API_KEY ? { COINGECKO_API_KEY: process.env.COINGECKO_API_KEY } : {}),
      ...(process.env.COINGECKO_API_PLAN ? { COINGECKO_API_PLAN: process.env.COINGECKO_API_PLAN } : {}),
      ...(process.env.DATABASE_URL ? { DATABASE_URL: process.env.DATABASE_URL } : {}),
    };
    const mcpConfig = {
      mcpServers: {
        fiber: {
          command: process.execPath,
          args: [fileURLToPath(new URL('./tools/mcp-server.ts', import.meta.url))],
          env,
        },
      },
    };
    mcpArgs.push('--mcp-config', JSON.stringify(mcpConfig));
    allowed.push('mcp__fiber__*');
  }
  if (webSearch) allowed.push('WebSearch');
  if (allowed.length) mcpArgs.push('--allowedTools', allowed.join(','));
  return [
    '-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--tools', webSearch ? 'WebSearch' : '',
    '--setting-sources', '', '--strict-mcp-config', ...mcpArgs,
    '--system-prompt', system, '--json-schema', JSON.stringify(schema),
  ];
}

async function runOnce(req: ClaudeRequest): Promise<ClaudeResult> {
  const model = req.model ?? MODEL;
  const res = JSON.parse(await exec(buildCliArgs(req), req.user, req.thinking));
  const u = res.usage ?? {};
  const meta: ClaudeMeta = {
    // modelUsage also lists a small auxiliary model; the one that wrote the answer has the most output tokens.
    model: Object.entries<{ outputTokens: number }>(res.modelUsage ?? {})
      .sort((a, b) => b[1].outputTokens - a[1].outputTokens)[0]?.[0] ?? model,
    duration_ms: res.duration_ms ?? null,
    usage: res.usage
      ? {
          input_tokens: u.input_tokens ?? 0,
          output_tokens: u.output_tokens ?? 0,
          cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
          cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
        }
      : null,
    cost_usd: res.total_cost_usd ?? null,
    error: null,
  };
  if (res.is_error || res.structured_output === undefined) {
    throw Object.assign(new Error(`claude error: ${String(res.result ?? res.subtype ?? 'no structured_output').slice(0, 500)}`), { meta });
  }
  return { output: res.structured_output, meta };
}

// HTTP path: with ANTHROPIC_API_KEY set (e.g. a judge without the claude CLI), call the Messages API directly.
const MODEL_IDS: Record<Model, string> = { sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };
// USD per million tokens: input, output, cache write (5 min), cache read.
const PRICES: Record<string, [number, number, number, number]> = {
  'claude-sonnet-5-5': [2, 10, 2.5, 0.1],
  'claude-haiku-5-5': [0.1, 0.5, 0.125, 0.01],
};

// Structured outputs reject string and number constraints. The CLI path keeps them; here they are dropped and the
// callers' own checks (isGrounded, DB constraints) stay the guard.
const UNSUPPORTED = new Set(['minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'maxItems']);
export function apiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(apiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema).flatMap(([k, v]) =>
    UNSUPPORTED.has(k) || (k === 'minItems' && typeof v === 'number' && v > 1) ? [] : [[k, apiSchema(v)]],
  ));
}

// Anthropic's server-side web search: the API runs the searches and returns results inline, no tool_use turn.
// Each search request is billed on top of tokens, at $10 per 1,000.
const WEB_SEARCH_USD = 10 / 1000;
const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 };

export function buildRequest({ system, schema, user, model = MODEL, thinking, tools, webSearch }: ClaudeRequest) {
  const apiTools = [...(tools?.length ? toAnthropicTools(tools) : []), ...(webSearch ? [WEB_SEARCH_TOOL] : [])];
  return {
    model: MODEL_IDS[model],
    max_tokens: 16000,
    // Tools and system are the same across a step's calls; the breakpoint caches them and leaves the message uncached.
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: user }],
    output_config: { format: { type: 'json_schema', schema: apiSchema(schema) } },
    ...(apiTools.length ? { tools: apiTools } : {}),
    // Sonnet 5.5 rejects thinking "disabled"; "between_tools" is its thinking-off mode.
    ...(thinking === false ? { thinking: { type: model === 'sonnet' ? 'between_tools' : 'disabled' } } : {}),
  };
}

export function parseResponse(res: any, duration_ms: number): ClaudeResult {
  const u = res.usage ?? {};
  const usage = {
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
  };
  const p = PRICES[res.model];
  const cost_usd = p
    ? (usage.input_tokens * p[0] + usage.output_tokens * p[1] + usage.cache_creation_input_tokens * p[2] + usage.cache_read_input_tokens * p[3]) / 1e6
    : null;
  const meta: ClaudeMeta = { model: res.model, duration_ms, usage, cost_usd, error: null };
  // Web search interleaves text with search blocks (and splits cited text): the answer is the text after the last of them.
  const content: { type: string; text?: string }[] = res.content ?? [];
  const tail = content.slice(content.findLastIndex((b) => b.type !== 'text') + 1);
  const text = tail.length ? tail.map((b) => b.text).join('') : undefined;
  if (res.stop_reason !== 'end_turn' || text === undefined) {
    throw Object.assign(new Error(`claude error: stop_reason ${res.stop_reason}`), { meta });
  }
  return { output: JSON.parse(text), meta };
}

export async function runApi(
  req: ClaudeRequest,
  key: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<ClaudeResult> {
  const started = Date.now();
  const maxTurns = req.maxToolTurns ?? 8;
  const baseBody = buildRequest(req);
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [...baseBody.messages];
  const totalUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  let totalCost: number | null = 0;
  let lastModel = baseBody.model;
  const toolCalls: ToolCallRecord[] = [];
  // Roles must alternate: content from a resumed (paused) turn joins the assistant message it continues.
  const pushAssistant = (content: unknown[]) => {
    const last = messages.at(-1)!;
    if (last.role === 'assistant') last.content = [...(last.content as unknown[]), ...content];
    else messages.push({ role: 'assistant', content });
  };

  for (let turn = 0; ; turn++) {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ ...baseBody, messages }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`anthropic HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
    const data: any = await res.json();
    lastModel = data.model ?? lastModel;
    const u = data.usage ?? {};
    const turnUsage = {
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
      cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
    };
    totalUsage.input_tokens += turnUsage.input_tokens;
    totalUsage.output_tokens += turnUsage.output_tokens;
    totalUsage.cache_creation_input_tokens += turnUsage.cache_creation_input_tokens;
    totalUsage.cache_read_input_tokens += turnUsage.cache_read_input_tokens;
    const p = PRICES[lastModel];
    if (p && totalCost !== null) {
      totalCost +=
        (turnUsage.input_tokens * p[0] +
          turnUsage.output_tokens * p[1] +
          turnUsage.cache_creation_input_tokens * p[2] +
          turnUsage.cache_read_input_tokens * p[3]) /
          1e6 +
        (u.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD;
    } else {
      totalCost = null;
    }

    // A long server-side web search pauses the turn; sending the assistant content back resumes it.
    if (data.stop_reason === 'pause_turn' && turn < maxTurns) {
      pushAssistant(data.content ?? []);
      continue;
    }

    if (data.stop_reason === 'tool_use') {
      const meta: ClaudeMeta = {
        model: lastModel,
        duration_ms: Date.now() - started,
        usage: { ...totalUsage },
        cost_usd: totalCost,
        error: null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      };
      if (!req.tools?.length) {
        throw Object.assign(new Error('claude error: stop_reason tool_use without tools'), { meta });
      }
      if (turn >= maxTurns) {
        throw Object.assign(new Error(`claude error: exceeded maxToolTurns (${maxTurns})`), { meta });
      }
      const blocks = (data.content ?? []).filter(
        (b: any): b is { type: 'tool_use'; id: string; name: string; input?: Record<string, unknown> } =>
          b?.type === 'tool_use',
      );
      const executed = await Promise.all(
        blocks.map((b) => executeToolCall(req.tools!, b.name, b.input ?? {}, req.toolContext ?? {}, b.id)),
      );
      const toolResults = executed.map(({ result, record }, idx) => {
        toolCalls.push(record);
        return {
          type: 'tool_result',
          tool_use_id: blocks[idx].id,
          content: result.ok ? JSON.stringify(result.data) : result.error,
          ...(result.ok ? {} : { is_error: true }),
        };
      });
      pushAssistant(data.content ?? []);
      messages.push({ role: 'user', content: toolResults });
      continue;
    }

    try {
      const parsed = parseResponse({ ...data, model: lastModel, usage: totalUsage }, Date.now() - started);
      parsed.meta.cost_usd = totalCost;
      if (toolCalls.length) parsed.meta.tool_calls = toolCalls;
      return parsed;
    } catch (err) {
      const meta = (err as { meta?: ClaudeMeta }).meta;
      if (meta) {
        meta.cost_usd = totalCost;
        if (toolCalls.length) meta.tool_calls = toolCalls;
      }
      throw err;
    }
  }
}

const runAny = (req: ClaudeRequest) => {
  const key = process.env.ANTHROPIC_API_KEY;
  return key && !isOauthToken(key) ? runApi(req, key) : runOnce(req);
};

export const runClaude: RunClaude = async (req) => {
  try {
    return await runAny(req);
  } catch {
    try {
      return await runAny(req);
    } catch (err) {
      const meta = (err as { meta?: ClaudeMeta }).meta;
      return {
        output: null,
        meta: { model: req.model ?? MODEL, duration_ms: null, usage: null, cost_usd: null, ...meta, error: (err as Error).message },
      };
    }
  }
};
