import type { Db } from '../db/pool.ts';

export const DEFAULT_X_DAILY_MAX = 4000;
export const DEFAULT_X_DAILY_USD = 0.55;
export const DEFAULT_X_USD_PER_1K = 0.16;
export const DEFAULT_X_READER_SHARE = 0.7;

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
