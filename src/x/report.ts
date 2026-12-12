import type { Db } from '../db/pool.ts';
import { DEFAULT_X_DAILY_MAX, xBudget } from './budget.ts';
import { normHandle } from './posts.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type XDayRow = {
  day: string;
  runs: number;
  errors: number;
  items: number;
  cost_usd: number;
  estimated: boolean;
};

export type XPersonRow = {
  entity_id: string | null;
  handle: string;
  name: string;
  stored: number;
  newest_at: Date | null;
};

export type XUsageCheck = {
  checked_at: Date;
  cycle_start: Date | null;
  actual_usd: number;
  estimated_usd: number;
  warning: string | null;
};

export type XReport = {
  per_day: XDayRow[];
  per_person: XPersonRow[];
  capped_days: string[];
  usage_check: XUsageCheck | null;
};

export type XSamplePerson = {
  entity_id: string | null;
  handle: string;
  urls: string[];
};

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6 + 0;
}

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer >= ${min}, got ${env[key]}`);
  return n;
}

export async function xReport(
  db: Db,
  days = 7,
  opts?: { now?: () => number; env?: NodeJS.ProcessEnv },
): Promise<XReport> {
  if (!Number.isFinite(days) || days <= 0) throw new Error(`days must be > 0, got ${days}`);
  const now = opts?.now ?? Date.now;
  const env = opts?.env ?? process.env;
  envInt(env, 'FIBER_X_DAILY_MAX', DEFAULT_X_DAILY_MAX, 0);
  const budget = xBudget(env);
  const dailyMax = budget.dailyItems;
  const usdPerItem = budget.usdPer1k / 1000;
  const since = new Date(now() - days * DAY_MS);

  const dayRows = (await db.query(
    `select to_char(started_at at time zone 'UTC', 'YYYY-MM-DD') as day,
            count(*)::int as runs,
            count(error)::int as errors,
            coalesce(sum(items), 0)::int as items,
            sum(cost_usd)::float8 as actual_cost_usd,
            count(cost_usd)::int as costed_runs
     from x_runs
     where started_at >= $1
     group by 1
     order by 1 desc`,
    [since],
  )).rows as {
    day: string;
    runs: number;
    errors: number;
    items: number;
    actual_cost_usd: number | null;
    costed_runs: number;
  }[];

  const per_day: XDayRow[] = dayRows.map((r) => {
    const estimated = r.costed_runs === 0;
    const cost_usd = round6(estimated ? r.items * usdPerItem : (r.actual_cost_usd ?? 0));
    return { day: r.day, runs: r.runs, errors: r.errors, items: r.items, cost_usd, estimated };
  });

  const capped_days = per_day.filter((d) => d.items >= dailyMax).map((d) => d.day);

  const personRows = (await db.query(
    `select a.entity_id,
            a.handle,
            coalesce(nullif(btrim(a.name), ''), a.handle) as name,
            count(i.id)::int as stored,
            a.newest_at
     from x_accounts a
     left join items i
       on i.source_id = 'x'
      and (i.x_handle = a.handle or (i.x_handle is null and a.entity_id is not null and i.author_id = a.entity_id))
      and coalesce(i.published_at, i.ingested_at) >= $1
     where a.status in ('active', 'dormant')
     group by a.handle, a.entity_id, a.name, a.newest_at
     order by stored desc, a.handle asc`,
    [since],
  )).rows as { entity_id: string | null; handle: string; name: string; stored: number; newest_at: Date | null }[];

  const per_person: XPersonRow[] = personRows.map((r) => ({
    entity_id: r.entity_id,
    handle: normHandle(r.handle),
    name: r.name,
    stored: r.stored,
    newest_at: r.newest_at,
  }));

  const usageRows = (await db.query(
    `select checked_at,
            cycle_start,
            coalesce(actual_usd, 0)::float8 as actual_usd,
            coalesce(estimated_usd, 0)::float8 as estimated_usd,
            warning
     from x_usage_checks
     order by checked_at desc
     limit 1`,
  )).rows as XUsageCheck[];
  const usage_check = usageRows[0] ?? null;

  return { per_day, per_person, capped_days, usage_check };
}

export async function sampleRecentPosts(
  db: Db,
  count = 5,
  hours = 24,
  opts?: { now?: () => number; random?: () => number },
): Promise<XSamplePerson[]> {
  const now = opts?.now ?? Date.now;
  const random = opts?.random ?? Math.random;
  const people = (await db.query(
    `select a.entity_id, a.handle
     from x_accounts a
     where a.status in ('active', 'dormant')
     order by a.handle asc`,
  )).rows as { entity_id: string | null; handle: string }[];

  if (people.length === 0 || count <= 0) return [];

  const pool = [...people];
  const n = Math.min(count, pool.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const picked = pool.slice(0, n);

  const since = new Date(now() - hours * HOUR_MS);
  const urlRows = (await db.query(
    `select a.handle, i.url
     from x_accounts a
     join items i
       on i.source_id = 'x'
      and (i.x_handle = a.handle or (i.x_handle is null and a.entity_id is not null and i.author_id = a.entity_id))
      and coalesce(i.published_at, i.ingested_at) >= $2
     where a.handle = any($1::text[])
     order by coalesce(i.published_at, i.ingested_at) desc, i.id desc`,
    [picked.map((p) => p.handle), since],
  )).rows as { handle: string; url: string }[];

  const byHandle = new Map<string, string[]>();
  for (const r of urlRows) {
    let list = byHandle.get(r.handle);
    if (!list) {
      list = [];
      byHandle.set(r.handle, list);
    }
    list.push(r.url);
  }

  return picked.map((p) => ({
    entity_id: p.entity_id,
    handle: normHandle(p.handle),
    urls: byHandle.get(p.handle) ?? [],
  }));
}

export function formatXReport(report: XReport, sample: XSamplePerson[], days = 7): string {
  const cappedSet = new Set(report.capped_days);
  const lines: string[] = [`x report, last ${days} d`];

  if (report.per_day.length === 0) {
    lines.push('  (no runs)');
  } else {
    lines.push(`  ${'day'.padEnd(10)}  ${'runs'.padStart(4)}  ${'errors'.padStart(6)}  ${'items'.padStart(6)}  ${'cost'.padStart(9)}`);
    for (const d of report.per_day) {
      const tags = [d.estimated ? 'est' : null, cappedSet.has(d.day) ? 'capped' : null].filter(Boolean);
      const suffix = tags.length ? `  (${tags.join(', ')})` : '';
      lines.push(
        `  ${d.day}  ${String(d.runs).padStart(4)}  ${String(d.errors).padStart(6)}  ${String(d.items).padStart(6)}  $${d.cost_usd.toFixed(4).padStart(8)}${suffix}`,
      );
    }
    const totalRuns = report.per_day.reduce((a, d) => a + d.runs, 0);
    const totalErrors = report.per_day.reduce((a, d) => a + d.errors, 0);
    const totalItems = report.per_day.reduce((a, d) => a + d.items, 0);
    const totalCost = report.per_day.reduce((a, d) => a + d.cost_usd, 0);
    const anyEst = report.per_day.some((d) => d.estimated);
    const allEst = report.per_day.every((d) => d.estimated);
    const totalSuffix = allEst ? '  (est)' : anyEst ? '  (includes est)' : '';
    lines.push(
      `  ${'total'.padEnd(10)}  ${String(totalRuns).padStart(4)}  ${String(totalErrors).padStart(6)}  ${String(totalItems).padStart(6)}  $${totalCost.toFixed(4).padStart(8)}${totalSuffix}`,
    );
  }

  const totalPeople = report.per_person.length;
  const withCursor = report.per_person.filter((p) => p.newest_at !== null).length;
  const withPosts = report.per_person.filter((p) => p.stored > 0).length;
  const totalStored = report.per_person.reduce((a, p) => a + p.stored, 0);
  const quiet = totalPeople - withPosts;
  lines.push(
    `  coverage: ${totalPeople} followed, ${withCursor} with cursor, ${withPosts} with posts (${totalStored} stored, ${quiet} with 0)`,
  );

  const noCursor = report.per_person.filter((p) => p.newest_at === null);
  if (noCursor.length > 0) {
    const shown = noCursor.slice(0, 8).map((p) => `@${p.handle}`).join(', ');
    const extra = noCursor.length > 8 ? ` (+${noCursor.length - 8} more)` : '';
    lines.push(`  no cursor (${noCursor.length}): ${shown}${extra}`);
  }

  lines.push(`  capped days: ${report.capped_days.length ? report.capped_days.join(', ') : 'none'}`);

  if (report.usage_check) {
    const u = report.usage_check;
    const warn = u.warning ? ` — WARNING: ${u.warning}` : '';
    lines.push(
      `  apify usage: $${u.actual_usd.toFixed(4)} actual vs $${u.estimated_usd.toFixed(4)} estimated (checked ${u.checked_at.toISOString()})${warn}`,
    );
  } else {
    lines.push('  apify usage: not checked yet');
  }

  lines.push(`sample (${sample.length} random followed, last 24h):`);
  if (sample.length === 0) {
    lines.push('  (no followed people)');
  } else {
    for (const s of sample) {
      const countLabel = `${s.urls.length} ${s.urls.length === 1 ? 'post' : 'posts'}`;
      lines.push(`  @${s.handle} (https://x.com/${s.handle}) — ${countLabel}`);
      for (const url of s.urls) lines.push(`    ${url}`);
    }
  }

  return lines.join('\n');
}
