import "server-only";
import type pg from "pg";
import { pool } from "./db.ts";
import { formatAgo } from "./format.ts";

export type LiveTone = "live" | "warn" | "idle";
export type LiveLine = { line: string; tone: LiveTone };

// Mirrors DEFAULT_X_DAILY_USD and DEFAULT_X_USD_PER_1K in src/x/budget.ts (web cannot import backend modules directly).
const DEFAULT_X_DAILY_USD = 0.55;
const DEFAULT_X_USD_PER_1K = 0.16;

function dailyCapUsd(env: NodeJS.ProcessEnv): number {
  const raw = env.FIBER_X_DAILY_USD?.trim();
  if (!raw) return DEFAULT_X_DAILY_USD;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_X_DAILY_USD;
}

function utcMidnight(ms: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const usd = (n: number) => `$${n.toFixed(4)}`;
const ago = (d: Date | string | null, now: number) => (d ? formatAgo(typeof d === "string" ? d : d.toISOString(), now) : "never");

type XLiveRow = {
  crowd_active: number;
  crowd_dormant: number;
  crowd_removed: number;
  auto_today: number;
  auto_total: number;
  runs_today: number;
  items_today: number;
  cost_today: number;
  last_run_at: Date | null;
  last_run_error_today: string | null;
  usage_warning: string | null;
  last_trends_at: Date | null;
  trends_calls_today: number;
  trends_cost_today: number;
  topics_created_today: number;
  topics_live: number;
  topics_retracted: number;
  search_topics_today: number;
  search_posts_today: number;
  search_cost_today: number;
  promoted_total: number;
  x_claims_24h: number;
  x_predictions: number;
};

const X_LIVE_SQL = `
select
  (select count(*) from x_accounts where status = 'active')::int as crowd_active,
  (select count(*) from x_accounts where status = 'dormant')::int as crowd_dormant,
  (select count(*) from x_accounts where status = 'removed')::int as crowd_removed,
  (select count(*) from x_accounts where origin = 'auto' and added_at >= $1)::int as auto_today,
  (select count(*) from x_accounts where origin = 'auto')::int as auto_total,
  (select count(*) from x_runs where started_at >= $1 and pass is distinct from 'topic')::int as runs_today,
  (select coalesce(sum(items), 0) from x_runs where started_at >= $1 and pass is distinct from 'topic')::int as items_today,
  (select coalesce(sum(coalesce(cost_usd, items * ${DEFAULT_X_USD_PER_1K} / 1000.0)), 0) from x_runs where started_at >= $1)::float8 as cost_today,
  (select max(started_at) from x_runs) as last_run_at,
  (select error from x_runs where started_at >= $1 order by started_at desc, id desc limit 1) as last_run_error_today,
  (select warning from x_usage_checks order by checked_at desc limit 1) as usage_warning,
  (select max(created_at) from llm_calls where step = 'topics') as last_trends_at,
  (select count(*) from llm_calls where step = 'topics' and created_at >= $1)::int as trends_calls_today,
  (select coalesce(sum((usage->>'cost_usd')::float8), 0) from llm_calls where step = 'topics' and created_at >= $1)::float8 as trends_cost_today,
  (select count(*) from entities where type = 'topic' and created_at >= $1)::int as topics_created_today,
  (select count(*) from entities where type = 'topic' and coalesce(meta->>'status', 'live') <> 'retracted')::int as topics_live,
  (select count(*) from entities where type = 'topic' and meta->>'status' = 'retracted')::int as topics_retracted,
  (select count(*) from x_runs where pass = 'topic' and started_at >= $1 and cardinality(handles) > 0)::int as search_topics_today,
  (select coalesce(sum(items), 0) from x_runs where pass = 'topic' and started_at >= $1)::int as search_posts_today,
  (select coalesce(sum(coalesce(cost_usd, items * ${DEFAULT_X_USD_PER_1K} / 1000.0)), 0) from x_runs where pass = 'topic' and started_at >= $1)::float8 as search_cost_today,
  (select count(*) from entities where type = 'person' and meta->>'auto' = 'true' and coalesce(meta->>'status', 'live') <> 'retracted')::int as promoted_total,
  (select count(distinct c.id)
     from claims c
     join edges ed on ed.src_kind = 'claim' and ed.src_id = c.id::text and ed.rel = 'evidenced_by' and ed.dst_kind = 'span' and ed.retracted_at is null
     join spans s on s.id::text = ed.dst_id
     join episodes e on e.id = s.episode_id
     where c.status = 'live' and c.created_at >= $2 and e.source_id = 'x')::int as x_claims_24h,
  (select count(*) from speaker_predictions where source_kind = 'x' and counts)::int as x_predictions
`;

export async function xLive(
  db: Pick<pg.Pool, "query"> = pool,
  opts?: { now?: number; env?: NodeJS.ProcessEnv },
): Promise<Record<string, LiveLine>> {
  const now = opts?.now ?? Date.now();
  const cap = dailyCapUsd(opts?.env ?? process.env);
  const todayStart = utcMidnight(now);
  const since24h = new Date(now - 86_400_000);

  const r = (await db.query<XLiveRow>(X_LIVE_SQL, [todayStart, since24h])).rows[0];
  const warning = r.usage_warning?.trim() || null;

  const readBase = `${r.runs_today} runs · ${r.items_today} posts · ${usd(r.cost_today)} of ${usd(cap)} · last ${ago(r.last_run_at, now)}`;
  const readWarn = (r.last_run_error_today !== null && r.last_run_error_today !== "stalled") || warning !== null;
  const readTone: LiveTone = readWarn ? "warn" : r.runs_today > 0 ? "live" : "idle";

  return {
    crowd: {
      line: `${r.crowd_active} active · ${r.crowd_dormant} dormant · ${r.crowd_removed} removed · +${r.auto_today} today`,
      tone: r.crowd_active > 0 ? "live" : "idle",
    },
    read: {
      line: warning ? `${readBase} · ${warning}` : readBase,
      tone: readTone,
    },
    trends: {
      line: `last call ${ago(r.last_trends_at, now)} · ${r.topics_created_today} topics created · ${usd(r.trends_cost_today)}`,
      tone: r.trends_calls_today > 0 ? "live" : "idle",
    },
    topics: {
      line: `${r.topics_live} live · ${r.topics_retracted} retracted`,
      tone: r.topics_live > 0 ? "live" : "idle",
    },
    search: {
      line: `${r.search_topics_today} topics · ${r.search_posts_today} posts · ${usd(r.search_cost_today)}`,
      tone: r.search_topics_today > 0 || r.search_posts_today > 0 ? "live" : "idle",
    },
    grow: {
      line: `${r.auto_today} added today · ${r.auto_total} auto`,
      tone: r.auto_today > 0 ? "live" : "idle",
    },
    claims: {
      line: `${r.promoted_total} auto speakers · ${r.x_claims_24h} claims in 24h`,
      tone: r.x_claims_24h > 0 ? "live" : "idle",
    },
    records: {
      line: `${r.x_predictions} predictions from X speakers`,
      tone: r.x_predictions > 0 ? "live" : "idle",
    },
  };
}
