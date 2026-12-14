import { z } from "zod";

import { config } from "../config";
import { isTransient, RetryableError, UpstreamError } from "../lib/errors";
import { childLogger } from "../lib/logger";

const log = childLogger({ module: "llm-client" });

// Not a credential: the proxy reads it as the project the call is attributed to.
const PROJECT = "yt-stream";
// The wire requires a cap; this is generous, not a budget. `claude -p` ignores it.
const DEFAULT_MAX_TOKENS = 8000;
const REQUEST_TIMEOUT_MS = 300_000;
const RETRY_DELAY_MS = 2000;

export interface LlmRequest {
  /** A proxy alias from proxy/proxy.yaml (sonnet, opus, haiku, test), never a provider model id. */
  model: string;
  system: string;
  user: string;
  maxTokens?: number;
  /** JSON Schema the answer must match, enforced by the provider: with it the text that comes back is that object. */
  outputSchema?: Record<string, unknown>;
  /** Base64 images shown to the model before the user text. */
  images?: { mediaType: "image/jpeg"; data: string }[];
}

export interface LlmResponse {
  text: string;
  /** What the proxy resolved the alias to, when it says. */
  model: string | null;
  stopReason: string | null;
  usage: { inputTokens: number; outputTokens: number };
  costUsd: number | null;
  latencyMs: number;
}

/** Every model call goes through this. Tests hand in fakeLlm; nothing in a test reaches the proxy. */
export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmResponse>;
  /**
   * True while calls are failing for a reason another call will not fix: no login, or a usage limit reached. A caller
   * that can do without its call (a caption crop, a naming tick) skips it, so an outage is not a failed row per call.
   */
  paused?(): boolean;
}

// What the proxy says when the login is gone, and when the account's usage limit is reached, with how long to hold off.
// The first call after that is the probe: a success ends the pause, the same failure starts it again.
const PAUSES: [RegExp, number][] = [
  [/not logged in|failed to authenticate|oauth/i, 5 * 60_000],
  [/hit your [^.]{0,40}limit|usage limit/i, 15 * 60_000],
];

/** How long calls should hold off after this failure; 0 for a failure of one call only. */
export function pauseFor(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  return PAUSES.find(([pattern]) => pattern.test(message))?.[1] ?? 0;
}

const MessageBody = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  model: z.string().nullish(),
  stop_reason: z.string().nullish(),
  usage: z.object({ input_tokens: z.number().default(0), output_tokens: z.number().default(0) }),
});

const ErrorBody = z.object({ error: z.object({ message: z.string().optional(), retryable: z.boolean().optional() }).optional() });

/** The schema as the provider takes it: plain JSON Schema, without the dialect marker some reject. */
export function toOutputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema);
  return rest;
}

export interface ProxyClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function proxyLlmClient(options: ProxyClientOptions = {}): LlmClient {
  const baseUrl = (options.baseUrl ?? config.LLM_PROXY_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function once(request: LlmRequest): Promise<LlmResponse> {
    const started = Date.now();
    const content = request.images?.length
      ? [
          ...request.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } })),
          { type: "text", text: request.user },
        ]
      : request.user;
    const body = {
      model: request.model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      system: request.system,
      messages: [{ role: "user", content }],
      ...(request.outputSchema ? { output_config: { format: { type: "json_schema", schema: request.outputSchema } } } : {}),
    };
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": PROJECT, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new RetryableError(`llm-proxy gave no answer within ${timeoutMs / 1000} s`, { cause: error });
      }
      throw new UpstreamError(503, `llm-proxy unreachable at ${baseUrl}`, { cause: error, retryable: true });
    }
    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const parsed = ErrorBody.safeParse(json);
      const message = parsed.success ? parsed.data.error?.message : undefined;
      throw new UpstreamError(response.status, `llm-proxy returned ${response.status}: ${message ?? "no message"}`, {
        retryable: parsed.success ? (parsed.data.error?.retryable ?? null) : null,
      });
    }
    const parsed = MessageBody.safeParse(json);
    if (!parsed.success) throw new UpstreamError(502, "llm-proxy answered outside the Messages shape", { retryable: false });
    const costHeader = response.headers.get("x-llm-proxy-cost-usd");
    const cost = Number(costHeader);
    return {
      text: parsed.data.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("").trim(),
      model: response.headers.get("x-llm-proxy-model") ?? parsed.data.model ?? null,
      stopReason: parsed.data.stop_reason ?? null,
      usage: { inputTokens: parsed.data.usage.input_tokens, outputTokens: parsed.data.usage.output_tokens },
      costUsd: costHeader !== null && Number.isFinite(cost) ? cost : null,
      latencyMs: Date.now() - started,
    };
  }

  const now = options.now ?? Date.now;
  let pausedUntil = 0;

  async function attempt(request: LlmRequest): Promise<LlmResponse> {
    try {
      return await once(request);
    } catch (error) {
      // One retry for what the proxy itself calls transient; a typo'd alias or a missing login fails the same way every time.
      const transient = error instanceof RetryableError || (error instanceof UpstreamError && isTransient(error));
      if (!transient || pauseFor(error) > 0) throw error;
      log.warn({ model: request.model, err: error instanceof Error ? error.message : String(error) }, "transient model failure, retrying once");
      await sleep(retryDelayMs);
      return once(request);
    }
  }

  return {
    async complete(request) {
      try {
        const response = await attempt(request);
        if (pausedUntil > 0) log.info("model calls answer again: pause over");
        pausedUntil = 0;
        return response;
      } catch (error) {
        const ms = pauseFor(error);
        if (ms > 0) {
          // Said once per pause, loudly: every skipped call after this is silent.
          if (now() >= pausedUntil) log.error({ err: error instanceof Error ? error.message : String(error), pauseS: ms / 1000 }, "model calls paused: the login or the usage limit needs a person");
          pausedUntil = now() + ms;
        }
        throw error;
      }
    },
    paused: () => now() < pausedUntil,
  };
}
