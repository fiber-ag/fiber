import type { Db } from '../db/pool.ts';

export const DEFAULT_X_DAILY_MAX = 4000;
export const DEFAULT_X_DAILY_USD = 0.55;
export const DEFAULT_X_USD_PER_1K = 0.16;
export const DEFAULT_X_READER_SHARE = 0.7;
export const DEFAULT_X_TOPIC_SHARE = 0.3;
// = Apify $10 monthly limit / $0.16 per 1k
export const DEFAULT_X_MONTHLY_MAX = 62500;

export type XBudget = {
  dailyItems: number;
  readerShare: number;
  usdPer1k: number;
  dailyUsd: number;
};

function envIntOrDefault(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) return fallback;
  return n;
}

function envFloatOrDefault(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  allowZero = true,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || (!allowZero && n === 0)) return fallback;
  return n;
}

export function utcMidnight(ms: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function utcMonthStart(ms: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

export type XRunUsage = {
  used_month: number;
  used_today: number;
  backfill_today: number;
  topic_today: number;
};

export async function xRunUsage(db: Db, nowMs: number): Promise<XRunUsage> {
  const todayStart = utcMidnight(nowMs);
  const monthStart = utcMonthStart(nowMs);
  return (
    await db.query<XRunUsage>(
      `select
         coalesce(sum(items), 0)::int as used_month,
         coalesce(sum(items) filter (where started_at >= $2), 0)::int as used_today,
         coalesce(sum(items) filter (where started_at >= $2 and pass = 'backfill'), 0)::int as backfill_today,
         coalesce(sum(items) filter (where started_at >= $2 and pass = 'topic'), 0)::int as topic_today
       from x_runs
       where started_at >= $1`,
      [monthStart, todayStart],
    )
  ).rows[0];
}

export function xBudget(env: NodeJS.ProcessEnv = process.env): XBudget {
  const dailyUsd = envFloatOrDefault(env, 'FIBER_X_DAILY_USD', DEFAULT_X_DAILY_USD, 0);
  const usdPer1k = envFloatOrDefault(env, 'FIBER_X_USD_PER_1K', DEFAULT_X_USD_PER_1K, 0, false);
  const dailyMax = envIntOrDefault(env, 'FIBER_X_DAILY_MAX', DEFAULT_X_DAILY_MAX, 0);
  const dailyItems = Math.min(dailyMax, Math.floor((dailyUsd * 1000) / usdPer1k));
  return { dailyItems, readerShare: DEFAULT_X_READER_SHARE, usdPer1k, dailyUsd };
}

export function estimateCost(items: number, usdPer1k = DEFAULT_X_USD_PER_1K): number {
  return Math.round(items * usdPer1k * 1e3) / 1e6 + 0;
}

export async function topicPassRanToday(db: Db, now: number): Promise<boolean> {
  const { rows } = await db.query<{ ran: boolean }>(
    `select exists(
       select 1 from x_runs
       where pass = 'topic' and started_at >= $1
     ) as ran`,
    [utcMidnight(now)],
  );
  return rows[0]?.ran ?? false;
}
