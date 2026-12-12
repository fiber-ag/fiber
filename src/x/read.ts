import { transaction, type Db } from '../db/pool.ts';
import { insertItem, markPolled } from '../poll.ts';
import { loadAliases } from '../registry.ts';
import { itemId } from '../rss.ts';
import { buildMatcher } from '../triage.ts';
import { estimateCost, topicPassRanToday, utcMidnight, xBudget } from './budget.ts';
import { normHandle, parsePosts, postItem, VALID_HANDLE, type XPost } from './posts.ts';

export { DEFAULT_X_DAILY_MAX } from './budget.ts';
export const DEFAULT_X_ACTOR = 'kaitoeasyapi~twitter-x-data-tweet-scraper-pay-per-result-cheapest';
export const DEFAULT_X_MONTHLY_MAX = 28000;
export const DEFAULT_X_BACKFILL_DAILY_MAX = 1000;
export const DEFAULT_X_BACKFILL_DAYS = 30;
export const DEFAULT_X_RUN_MAX = 50;
// Apify's Free plan caps every run at 50 items; clamping keeps a 50-item page treated as full so paging still runs.
export const MAX_X_RUN_MAX = 50;
export const DEFAULT_X_WINDOW_DAYS = 7;

const MAX_BATCH_HANDLES = 15;
const MAX_QUERY_LEN = 500;
const DAY_MS = 86_400_000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const BACKFILL_FRESH_RESERVE = 300;
const CURSOR_LAG_MS = 900_000;
const DUMMY_TIME = new Date(0);
const APIFY_TIMEOUT_MS = 180_000;

export type Reader = (
  handles: string[],
  since: Date,
  maxItems: number,
  until?: Date,
) => Promise<{ raw: unknown[]; cost_usd: number | null }>;

export function formatXTime(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)}_${iso.slice(11, 19)}_UTC`;
}

export function buildQuery(handles: string[], since: Date, until?: Date): string {
  const from = handles.map((h) => `from:${h}`).join(' OR ');
  const range = until
    ? `since:${formatXTime(since)} until:${formatXTime(until)}`
    : `since:${formatXTime(since)}`;
  return `(${from}) -filter:replies ${range}`;
}

export function apifyReader(env: NodeJS.ProcessEnv = process.env): Reader {
  const token = env.APIFY_TOKEN?.trim();
  if (!token) throw new Error('APIFY_TOKEN is not set');
  const actor = env.FIBER_X_ACTOR?.trim() || DEFAULT_X_ACTOR;
  const url = `https://api.apify.com/v2/acts/${encodeURIComponent(actor)}/run-sync-get-dataset-items`;

  return async (handles, since, maxItems, until) => {
    const query = buildQuery(handles, since, until);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        searchTerms: [query],
        queryType: 'Latest',
        maxItems,
      }),
      signal: AbortSignal.timeout(APIFY_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const snippet = body.replaceAll(token, '[redacted]').slice(0, 200);
      throw new Error(snippet ? `Apify HTTP ${res.status}: ${snippet}` : `Apify HTTP ${res.status}`);
    }
    const raw = await res.json();
    if (!Array.isArray(raw)) throw new Error('Apify returned non-array dataset items');
    return { raw, cost_usd: null };
  };
}

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer >= ${min}, got ${env[key]}`);
  return n;
}

function utcMonthStart(ms: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

type FollowedPerson = {
  id: string;
  name: string;
  handle: string;
  newest_at: Date | null;
  backfilled_to: Date | null;
};

type CapReason = 'monthly' | 'daily' | null;

type PollState = {
  usedToday: number;
  backfillUsedToday: number;
  usedThisMonth: number;
  runs: number;
  stored: number;
  dropped: number;
  capReason: CapReason;
  errors: string[];
};

type ReadPass = 'fresh' | 'backfill';
type WindowStatus = 'complete' | 'capped' | 'error' | 'stalled';

type PollContext = {
  db: Db;
  read: Reader;
  now: () => number;
  actor: string;
  dailyMax: number;
  usdPer1k: number;
  monthlyMax: number;
  backfillDailyMax: number;
  backfillHorizonMs: number;
  runMax: number;
  windowMs: number;
  match: ReturnType<typeof buildMatcher>;
  followedByHandle: Map<string, FollowedPerson>;
  stalledToday: Set<string>;
  loggedSkips: Set<string>;
  state: PollState;
};

function budgetStatus(ctx: PollContext, pass: ReadPass): { left: number; capReason: CapReason } {
  const monthlyLeft = ctx.monthlyMax - ctx.state.usedThisMonth;
  if (monthlyLeft <= 0) return { left: 0, capReason: 'monthly' };
  const dailyLeft = ctx.dailyMax - ctx.state.usedToday;
  if (dailyLeft <= 0) return { left: 0, capReason: 'daily' };
  if (pass === 'fresh') return { left: Math.min(monthlyLeft, dailyLeft), capReason: null };
  const backfillCapLeft = ctx.backfillDailyMax - ctx.state.backfillUsedToday;
  const reserveLeft = dailyLeft - BACKFILL_FRESH_RESERVE;
  return { left: Math.max(0, Math.min(monthlyLeft, backfillCapLeft, reserveLeft)), capReason: null };
}

function isTimeoutOrAbort(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 5) return false;
  const e = err as { name?: unknown; code?: unknown; cause?: unknown };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  if (
    e.code === 'ABORT_ERR' ||
    e.code === 'ETIMEDOUT' ||
    e.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    e.code === 'UND_ERR_BODY_TIMEOUT' ||
    e.code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return true;
  }
  return e.cause ? isTimeoutOrAbort(e.cause, depth + 1) : false;
}

function stalledBatchKey(pass: ReadPass, handles: string[]): string {
  return `${pass}:${[...new Set(handles)].sort().join(',')}`;
}

// Keep every batch within 15 handles and 500 characters even when paging appends `until:...`.
export function chunkBatches<T extends { handle: string }>(people: T[]): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  for (const person of people) {
    const candidate = [...current, person];
    const len = buildQuery(candidate.map((p) => p.handle), DUMMY_TIME, DUMMY_TIME).length;
    if (current.length > 0 && (candidate.length > MAX_BATCH_HANDLES || len > MAX_QUERY_LEN)) {
      batches.push(current);
      current = [person];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function recordRun(
  db: Db,
  startedAt: Date,
  actor: string,
  handles: string[],
  since: Date,
  items: number,
  costUsd: number | null,
  error: string | null,
  pass: ReadPass,
  usdPer1k: number,
) {
  const resolvedCost = costUsd ?? estimateCost(items, usdPer1k);
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [startedAt, actor, handles, since, items, resolvedCost, error, pass],
  );
}

async function readWindow(
  ctx: PollContext,
  pass: ReadPass,
  handles: string[],
  windowSince: Date,
  windowEndMs: number,
  initialUntil: Date | undefined,
): Promise<{ status: WindowStatus; maxStoredByEntity: Map<string, Date>; oldestReached: Date | null }> {
  const maxStoredByEntity = new Map<string, Date>();
  const batchKey = stalledBatchKey(pass, handles);
  if (ctx.stalledToday.has(batchKey)) {
    if (!ctx.loggedSkips.has(batchKey)) {
      ctx.loggedSkips.add(batchKey);
      console.log(`x: skipping stalled ${pass} batch handles=${handles.join(',')}`);
    }
    return { status: 'stalled', maxStoredByEntity, oldestReached: null };
  }

  let until = initialUntil;
  let prevOldestMs: number | null = null;
  let oldestReachedMs: number | null = null;

  for (;;) {
    const budget = budgetStatus(ctx, pass);
    if (budget.left <= 0) {
      if (budget.capReason) ctx.state.capReason = budget.capReason;
      return {
        status: 'capped',
        maxStoredByEntity,
        oldestReached: oldestReachedMs !== null ? new Date(oldestReachedMs) : null,
      };
    }
    const n = Math.min(ctx.runMax, budget.left);
    const startedAt = new Date(ctx.now());

    let result: { raw: unknown[]; cost_usd: number | null };
    try {
      result = await ctx.read(handles, windowSince, n, until);
    } catch (err) {
      const msg = (err as Error).message || String(err);
      const charged = isTimeoutOrAbort(err) ? n : 0;
      ctx.state.runs++;
      ctx.state.usedToday += charged;
      ctx.state.usedThisMonth += charged;
      if (pass === 'backfill') ctx.state.backfillUsedToday += charged;
      ctx.state.errors.push(msg);
      console.log(`x: failed: ${msg}`);
      await recordRun(ctx.db, startedAt, ctx.actor, handles, windowSince, charged, null, msg, pass, ctx.usdPer1k);
      return { status: 'error', maxStoredByEntity, oldestReached: null };
    }

    ctx.state.runs++;
    ctx.state.usedToday += result.raw.length;
    ctx.state.usedThisMonth += result.raw.length;
    if (pass === 'backfill') ctx.state.backfillUsedToday += result.raw.length;

    const { posts, skipped } = parsePosts(result.raw);
    const toStore: { post: XPost; author: FollowedPerson }[] = [];
    let pageDropped = skipped.length;
    for (const post of posts) {
      const author = ctx.followedByHandle.get(normHandle(post.handle));
      if ((post.kind === 'post' || post.kind === 'quote') && author) {
        toStore.push({ post, author });
      } else {
        pageDropped++;
      }
    }

    let pageStored = 0;
    const pageMax = new Map<string, Date>();
    try {
      if (toStore.length > 0) {
        await transaction(ctx.db, async (client) => {
          for (const { post, author } of toStore) {
            const item = postItem(post, author.name);
            const r = await insertItem(client, 'x', itemId(item.url), item, ctx.match, null, author.id);
            if (r.inserted) pageStored++;
            const prev = pageMax.get(author.id);
            if (!prev || post.created_at.getTime() > prev.getTime()) pageMax.set(author.id, post.created_at);
          }
        });
      }
    } catch (err) {
      const msg = (err as Error).message || String(err);
      ctx.state.errors.push(msg);
      console.log(`x: failed: ${msg}`);
      await recordRun(ctx.db, startedAt, ctx.actor, handles, windowSince, result.raw.length, result.cost_usd, msg, pass, ctx.usdPer1k);
      return { status: 'error', maxStoredByEntity, oldestReached: null };
    }

    const pageOldestMs = posts.length > 0 ? Math.min(...posts.map((p) => p.created_at.getTime())) : null;
    if (pageOldestMs !== null) {
      oldestReachedMs = oldestReachedMs === null ? pageOldestMs : Math.min(oldestReachedMs, pageOldestMs);
    }

    let outcome: WindowStatus | null = null;
    if (result.raw.length < n) {
      outcome = 'complete';
    } else {
      const nextBudget = budgetStatus(ctx, pass);
      if (nextBudget.left <= 0) {
        if (nextBudget.capReason) ctx.state.capReason = nextBudget.capReason;
        outcome = 'capped';
      } else if (pageOldestMs === null) {
        outcome = 'stalled';
      } else if (prevOldestMs !== null && pageOldestMs >= prevOldestMs) {
        outcome = 'stalled';
      }
    }

    const runError = outcome === 'stalled' ? 'stalled' : null;
    await recordRun(ctx.db, startedAt, ctx.actor, handles, windowSince, result.raw.length, result.cost_usd, runError, pass, ctx.usdPer1k);
    ctx.state.stored += pageStored;
    ctx.state.dropped += pageDropped;
    for (const [entityId, createdAt] of pageMax) {
      const prev = maxStoredByEntity.get(entityId);
      if (!prev || createdAt.getTime() > prev.getTime()) maxStoredByEntity.set(entityId, createdAt);
    }

    if (outcome !== null) {
      if (outcome === 'stalled') ctx.stalledToday.add(batchKey);
      return {
        status: outcome,
        maxStoredByEntity,
        oldestReached: outcome === 'capped' && oldestReachedMs !== null ? new Date(oldestReachedMs) : null,
      };
    }

    prevOldestMs = pageOldestMs!;
    until = new Date(Math.min(windowEndMs, pageOldestMs! + 1000));
  }
}

async function runFreshPass(ctx: PollContext, followed: FollowedPerson[]): Promise<void> {
  const batches = chunkBatches(followed);
  for (const batch of batches) {
    const batchBudget = budgetStatus(ctx, 'fresh');
    if (batchBudget.left <= 0) {
      if (batchBudget.capReason) ctx.state.capReason = batchBudget.capReason;
      break;
    }

    const readStart = ctx.now();
    const defaultSince = readStart - SEVEN_DAYS_MS;
    const handles = batch.map((p) => p.handle);
    let batchSinceMs = Math.min(...batch.map((p) => (p.newest_at ? p.newest_at.getTime() : defaultSince)));

    for (;;) {
      const windowBudget = budgetStatus(ctx, 'fresh');
      if (windowBudget.left <= 0) {
        if (windowBudget.capReason) ctx.state.capReason = windowBudget.capReason;
        break;
      }

      const batchSince = new Date(batchSinceMs);
      const windowEndMs = Math.min(readStart, batchSinceMs + ctx.windowMs);
      const isFinalWindow = windowEndMs >= readStart;
      const initialUntil = windowEndMs < readStart ? new Date(windowEndMs) : undefined;

      const { status, maxStoredByEntity } = await readWindow(ctx, 'fresh', handles, batchSince, windowEndMs, initialUntil);
      if (status !== 'complete') break;

      const windowFloorMs = Math.min(windowEndMs, readStart - CURSOR_LAG_MS);
      const readAt = new Date(ctx.now());
      const nextCursors = batch.map((person) => new Date(Math.max(
        windowFloorMs,
        person.newest_at?.getTime() ?? -Infinity,
        maxStoredByEntity.get(person.id)?.getTime() ?? -Infinity,
      )));
      const wasNew = batch.map((person) => person.newest_at === null);

      await transaction(ctx.db, async (client) => {
        for (let i = 0; i < batch.length; i++) {
          await client.query(
            `insert into x_cursors (entity_id, newest_at, read_at, backfilled_to)
             values ($1, $2, $3, $4)
             on conflict (entity_id) do update
               set newest_at = greatest(x_cursors.newest_at, excluded.newest_at),
                   read_at = excluded.read_at`,
            [batch[i].id, nextCursors[i], readAt, wasNew[i] ? batchSince : null],
          );
        }
      });
      for (let i = 0; i < batch.length; i++) {
        batch[i].newest_at = nextCursors[i];
        if (wasNew[i]) batch[i].backfilled_to = batchSince;
      }

      if (isFinalWindow) break;
      const nextSinceMs = Math.min(...batch.map((p) => p.newest_at!.getTime()));
      if (nextSinceMs <= batchSinceMs) break;
      batchSinceMs = nextSinceMs;
    }

    if (ctx.state.capReason) break;
  }
}

async function runBackfillPass(ctx: PollContext, followed: FollowedPerson[]): Promise<void> {
  if (ctx.state.capReason) return;

  const horizonMs = ctx.now() - ctx.backfillHorizonMs;
  const candidates = followed
    .filter((p): p is FollowedPerson & { backfilled_to: Date } =>
      p.backfilled_to !== null && p.backfilled_to.getTime() > horizonMs,
    )
    .sort((a, b) => b.backfilled_to.getTime() - a.backfilled_to.getTime() || a.id.localeCompare(b.id));

  const batches = chunkBatches(candidates);
  for (const batch of batches) {
    const batchBudget = budgetStatus(ctx, 'backfill');
    if (batchBudget.left <= 0) {
      if (batchBudget.capReason) ctx.state.capReason = batchBudget.capReason;
      break;
    }

    const handles = batch.map((p) => p.handle);
    let floorMs = Math.max(...batch.map((p) => p.backfilled_to.getTime()));

    while (floorMs > horizonMs) {
      const windowBudget = budgetStatus(ctx, 'backfill');
      if (windowBudget.left <= 0) {
        if (windowBudget.capReason) ctx.state.capReason = windowBudget.capReason;
        break;
      }

      const windowStartMs = Math.max(horizonMs, floorMs - ctx.windowMs);
      const windowStart = new Date(windowStartMs);
      const { status, oldestReached } = await readWindow(ctx, 'backfill', handles, windowStart, floorMs, new Date(floorMs));
      const newFloor =
        status === 'complete'
          ? windowStart
          : status === 'capped' && oldestReached !== null
            ? new Date(Math.max(windowStartMs, oldestReached.getTime()))
            : null;
      if (newFloor === null) break;

      const readAt = new Date(ctx.now());
      await transaction(ctx.db, async (client) => {
        for (const person of batch) {
          await client.query(
            `update x_cursors
                set backfilled_to = least(backfilled_to, $2),
                    read_at = $3
              where entity_id = $1
                and backfilled_to is not null`,
            [person.id, newFloor, readAt],
          );
        }
      });
      for (const person of batch) {
        person.backfilled_to = new Date(Math.min(person.backfilled_to.getTime(), newFloor.getTime()));
      }

      if (status !== 'complete') break;
      const nextFloorMs = Math.max(...batch.map((p) => p.backfilled_to.getTime()));
      if (nextFloorMs >= floorMs) break;
      floorMs = nextFloorMs;
    }

    if (budgetStatus(ctx, 'backfill').left <= 0) break;
  }
}

export async function pollX(
  db: Db,
  opts?: { read?: Reader; now?: () => number; env?: NodeJS.ProcessEnv },
): Promise<{ runs: number; stored: number; dropped: number; capped: boolean }> {
  const now = opts?.now ?? Date.now;
  const env = opts?.env ?? process.env;
  const actor = env.FIBER_X_ACTOR?.trim() || DEFAULT_X_ACTOR;
  const budget = xBudget(env);
  const monthlyMax = envInt(env, 'FIBER_X_MONTHLY_MAX', DEFAULT_X_MONTHLY_MAX, 0);
  const backfillDailyMax = envInt(env, 'FIBER_X_BACKFILL_DAILY_MAX', DEFAULT_X_BACKFILL_DAILY_MAX, 0);
  const backfillHorizonMs = envInt(env, 'FIBER_X_BACKFILL_DAYS', DEFAULT_X_BACKFILL_DAYS, 0) * DAY_MS;
  const runMax = Math.min(envInt(env, 'FIBER_X_RUN_MAX', DEFAULT_X_RUN_MAX, 1), MAX_X_RUN_MAX);
  const windowMs = envInt(env, 'FIBER_X_WINDOW_DAYS', DEFAULT_X_WINDOW_DAYS, 1) * DAY_MS;

  const nowMs = now();
  const todayStart = utcMidnight(nowMs);
  const monthStart = utcMonthStart(nowMs);
  const ranToday = await topicPassRanToday(db, nowMs);
  const dailyMax = ranToday ? budget.dailyItems : Math.floor(budget.dailyItems * budget.readerShare);
  const usage: { used_month: number; used_today: number; backfill_today: number } = (await db.query(
    `select
       coalesce(sum(items), 0)::int as used_month,
       coalesce(sum(items) filter (where started_at >= $2), 0)::int as used_today,
       coalesce(sum(items) filter (where started_at >= $2 and pass = 'backfill'), 0)::int as backfill_today
     from x_runs
     where started_at >= $1`,
    [monthStart, todayStart],
  )).rows[0];

  if (usage.used_month >= monthlyMax) {
    await markPolled(db, 'x', 'monthly cap reached');
    return { runs: 0, stored: 0, dropped: 0, capped: true };
  }
  if (usage.used_today >= dailyMax) {
    await markPolled(db, 'x', 'daily cap reached');
    return { runs: 0, stored: 0, dropped: 0, capped: true };
  }

  const followedRows: { id: string; name: string; handle: string; newest_at: Date | null; backfilled_to: Date | null }[] = (await db.query(
    `select e.id, e.name, e.meta->>'x_handle' as handle, c.newest_at, c.backfilled_to
     from entities e
     left join x_cursors c on c.entity_id = e.id
     where e.type = 'person'
       and e.meta->>'follow' = 'true'
       and nullif(btrim(e.meta->>'x_handle'), '') is not null
     order by c.newest_at asc nulls first, e.id asc`,
  )).rows;

  const followed: FollowedPerson[] = [];
  for (const row of followedRows) {
    const handle = normHandle(row.handle);
    if (!VALID_HANDLE.test(handle)) {
      console.log(`x: skipping invalid handle for ${row.id}: ${JSON.stringify(row.handle)}`);
      continue;
    }
    followed.push({
      id: row.id,
      name: row.name,
      handle,
      newest_at: row.newest_at,
      backfilled_to: row.backfilled_to,
    });
  }

  if (followed.length === 0) {
    await markPolled(db, 'x', null);
    return { runs: 0, stored: 0, dropped: 0, capped: false };
  }

  const stalledRows: { pass: ReadPass; handles: string[] }[] = (await db.query(
    `select pass, handles from x_runs
     where started_at >= $1 and error = 'stalled' and pass in ('fresh', 'backfill')`,
    [todayStart],
  )).rows;

  const ctx: PollContext = {
    db,
    read: opts?.read ?? apifyReader(env),
    now,
    actor,
    dailyMax,
    usdPer1k: budget.usdPer1k,
    monthlyMax,
    backfillDailyMax,
    backfillHorizonMs,
    runMax,
    windowMs,
    match: buildMatcher(await loadAliases(db)),
    followedByHandle: new Map(followed.map((p) => [p.handle, p])),
    stalledToday: new Set(stalledRows.map((r) => stalledBatchKey(r.pass, r.handles))),
    loggedSkips: new Set(),
    state: {
      usedToday: usage.used_today,
      backfillUsedToday: usage.backfill_today,
      usedThisMonth: usage.used_month,
      runs: 0,
      stored: 0,
      dropped: 0,
      capReason: null,
      errors: [],
    },
  };

  await runFreshPass(ctx, followed);
  await runBackfillPass(ctx, followed);

  const capError =
    ctx.state.capReason === 'monthly'
      ? 'monthly cap reached'
      : ctx.state.capReason === 'daily'
        ? 'daily cap reached'
        : null;
  await markPolled(db, 'x', capError ?? ctx.state.errors[0] ?? null);
  return {
    runs: ctx.state.runs,
    stored: ctx.state.stored,
    dropped: ctx.state.dropped,
    capped: ctx.state.capReason !== null,
  };
}
