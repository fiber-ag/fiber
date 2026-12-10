import { z } from "zod";

// docker compose passes an unset variable on as an empty string; blank means unset, so the default or "off" applies.
const blank = (v: unknown): unknown => (typeof v === "string" && v.trim() === "" ? undefined : v);

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8092),
  PG_HOST: z.string().min(1),
  PG_PORT: z.coerce.number().int().positive().default(5434),
  PG_DATABASE: z.string().min(1),
  PG_USER: z.string().min(1),
  PG_PASSWORD: z.string().min(1),
  // The speech service's session socket. Tunnelled from the box in development.
  SPEECH_URL: z.string().min(1).default("ws://127.0.0.1:8100/sessions"),
  // The llm-proxy. Host loopback 4002 is where compose.local.yaml publishes it; inside compose it is http://llm-proxy:4000.
  LLM_PROXY_URL: z.url().default("http://127.0.0.1:4002"),
  API_SHARED_SECRET: z.string().min(1),
  // How many live events a session keeps for SSE reconnects before a client must refetch the snapshot.
  SSE_RING_CAPACITY: z.coerce.number().int().positive().default(1000),
  // Fiber, where settled turns are pushed and the plan is read. Unset: the pusher and scheduler stay off.
  FIBER_URL: z.preprocess(blank, z.url().optional()),
  BOX_INGEST_TOKEN: z.preprocess(blank, z.string().min(1).optional()),
  BOX_ID: z.preprocess(blank, z.string().min(1).default("monash")),
  // The box ceiling on concurrent sessions; Fiber's plan may ask for fewer.
  MAX_SLOTS: z.preprocess(blank, z.coerce.number().int().positive().default(3)),
  // The commit this image was built from, reported in the heartbeat.
  GIT_SHA: z.preprocess(blank, z.string().min(1).default("dev")),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = Env.safeParse(env);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  throw new Error(`Invalid environment:\n  ${problems.join("\n  ")}`);
}

/** The pusher and scheduler run only when both settings are present; otherwise this says which are missing. */
export function attachment(c: Pick<Config, "FIBER_URL" | "BOX_INGEST_TOKEN">): { attached: boolean; missing: string[] } {
  const missing = [c.FIBER_URL === undefined ? "FIBER_URL" : null, c.BOX_INGEST_TOKEN === undefined ? "BOX_INGEST_TOKEN" : null].filter((m): m is string => m !== null);
  return { attached: missing.length === 0, missing };
}

export const config = loadConfig(process.env);
