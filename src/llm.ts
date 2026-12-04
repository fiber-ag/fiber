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

export function childEnv(env: NodeJS.ProcessEnv = process.env, thinking?: boolean): NodeJS.ProcessEnv {
  // With ANTHROPIC_API_KEY set the CLI prefers it over the OAuth token and fails 401.
  const { ANTHROPIC_API_KEY: _, ...rest } = env;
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

export const runClaude: RunClaude = async (req) => {
  try {
    return await runOnce(req);
  } catch {
    try {
      return await runOnce(req);
    } catch (err) {
      const meta = (err as { meta?: ClaudeMeta }).meta;
      return {
        output: null,
        meta: { model: req.model ?? MODEL, duration_ms: null, usage: null, cost_usd: null, ...meta, error: (err as Error).message },
      };
    }
  }
};
