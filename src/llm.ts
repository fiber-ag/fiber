import { spawn } from 'node:child_process';

export const MODEL = 'sonnet';
export type Model = 'sonnet' | 'haiku';
// A batch of five items with thinking can take over two minutes.
const TIMEOUT_MS = 240_000;

// thinking: false runs the model without extended thinking (MAX_THINKING_TOKENS=0); left out, the CLI default applies.
export type ClaudeRequest = { system: string; schema: object; user: string; model?: Model; thinking?: boolean };
export type ClaudeMeta = {
  model: string;
  duration_ms: number | null;
  usage: Record<string, number> | null;
  cost_usd: number | null;
  error: string | null;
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
  return thinking === false ? { ...rest, MAX_THINKING_TOKENS: '0' } : rest;
}

function exec(args: string[], thinking?: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { env: childEnv(process.env, thinking), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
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

async function runOnce({ system, schema, user, model = MODEL, thinking }: ClaudeRequest): Promise<ClaudeResult> {
  const args = [
    '-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--tools', '',
    '--setting-sources', '', '--strict-mcp-config',
    '--system-prompt', system, '--json-schema', JSON.stringify(schema), user,
  ];
  const res = JSON.parse(await exec(args, thinking));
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

export function buildRequest({ system, schema, user, model = MODEL, thinking }: ClaudeRequest) {
  return {
    model: MODEL_IDS[model],
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: user }],
    output_config: { format: { type: 'json_schema', schema: apiSchema(schema) } },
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
  const text = (res.content ?? []).find((b: { type: string }) => b.type === 'text')?.text;
  if (res.stop_reason !== 'end_turn' || text === undefined) {
    throw Object.assign(new Error(`claude error: stop_reason ${res.stop_reason}`), { meta });
  }
  return { output: JSON.parse(text), meta };
}

async function runHttp(req: ClaudeRequest, key: string): Promise<ClaudeResult> {
  const started = Date.now();
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(buildRequest(req)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`anthropic HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return parseResponse(await res.json(), Date.now() - started);
}

const runAny = (req: ClaudeRequest) => {
  const key = process.env.ANTHROPIC_API_KEY;
  return key && !isOauthToken(key) ? runHttp(req, key) : runOnce(req);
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
