import type { Db } from '../db/pool.ts';
import { utcMidnight } from './budget.ts';

const APIFY_USAGE_URL = 'https://api.apify.com/v2/users/me/usage/monthly';
const APIFY_USAGE_TIMEOUT_MS = 30_000;
const WARN_RATIO = 1.2;

export type UsageCheckResult = {
  actual: number;
  estimated: number;
  warning: string | null;
};

export async function checkApifyUsage(
  db: Db,
  opts?: { fetch?: typeof fetch; now?: () => number; env?: NodeJS.ProcessEnv },
): Promise<UsageCheckResult | null> {
  const env = opts?.env ?? process.env;
  const token = env.APIFY_TOKEN?.trim();
  if (!token) return null;

  const now = opts?.now ?? Date.now;
  const nowMs = now();
  const todayStart = utcMidnight(nowMs);

  const { rows: existing } = await db.query<{ checked: boolean }>(
    `select exists(
       select 1 from x_usage_checks
       where checked_at >= $1
     ) as checked`,
    [todayStart],
  );
  if (existing[0]?.checked) return null;

  const fetchFn = opts?.fetch ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(APIFY_USAGE_URL, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(APIFY_USAGE_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).replaceAll(token, '[redacted]');
    throw new Error(`Apify usage fetch failed: ${msg}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const snippet = text.replaceAll(token, '[redacted]').slice(0, 200);
    throw new Error(snippet ? `Apify HTTP ${res.status}: ${snippet}` : `Apify HTTP ${res.status}`);
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).replaceAll(token, '[redacted]');
    throw new Error(`Apify usage invalid JSON: ${msg}`);
  }

  const data = (payload as { data?: unknown } | null)?.data as
    | {
        usageCycle?: { startAt?: unknown };
        totalUsageCreditsUsdAfterVolumeDiscount?: unknown;
      }
    | undefined;
  const actual = data?.totalUsageCreditsUsdAfterVolumeDiscount;
  if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0) {
    throw new Error('Apify usage response missing numeric totalUsageCreditsUsdAfterVolumeDiscount');
  }
  const startAtRaw = data?.usageCycle?.startAt;
  const cycleStartMs = typeof startAtRaw === 'string' ? Date.parse(startAtRaw) : NaN;
  if (!Number.isFinite(cycleStartMs)) {
    throw new Error('Apify usage response missing valid usageCycle.startAt');
  }
  const cycleStart = new Date(cycleStartMs);

  const { rows: estRows } = await db.query<{ estimated: number }>(
    `select coalesce(sum(cost_usd), 0)::float8 as estimated
     from x_runs
     where started_at >= $1`,
    [cycleStart],
  );
  const estimated = estRows[0]?.estimated ?? 0;

  const warning =
    actual > estimated * WARN_RATIO
      ? `apify usage $${actual.toFixed(4)} is more than 20% above estimate $${estimated.toFixed(4)}; raise FIBER_X_USD_PER_1K`
      : null;

  await db.query(
    `insert into x_usage_checks (checked_at, cycle_start, actual_usd, estimated_usd, warning)
     values ($1, $2, $3, $4, $5)`,
    [new Date(nowMs), cycleStart, actual, estimated, warning],
  );

  if (warning) console.log(`x usage: ${warning}`);

  return { actual, estimated, warning };
}
