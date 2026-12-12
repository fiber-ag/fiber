import { transaction, type Db } from '../db/pool.ts';
import { insertItem, markPolled } from '../poll.ts';
import { loadAliases } from '../registry.ts';
import { itemId } from '../rss.ts';
import { buildMatcher } from '../triage.ts';
import { DEFAULT_X_USD_PER_1K, estimateCost, topicPassRanToday, utcMidnight, xBudget } from './budget.ts';
import { syncSeeds, upsertAuthor } from './crowd.ts';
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

export type Searcher = (query: string, maxItems: number) => Promise<{ raw: unknown[]; cost_usd: number | null }>;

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

function apifyCaller(env: NodeJS.ProcessEnv = process.env) {
  const token = env.APIFY_TOKEN?.trim();
  if (!token) throw new Error('APIFY_TOKEN is not set');
  const actor = env.FIBER_X_ACTOR?.trim() || DEFAULT_X_ACTOR;
  const url = `https://api.apify.com/v2/acts/${encodeURIComponent(actor)}/run-sync-get-dataset-items`;

  return async function callActor(body: Record<string, unknown>): Promise<{ raw: unknown[]; cost_usd: number | null }> {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(APIFY_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const snippet = text.replaceAll(token, '[redacted]').slice(0, 200);
      throw new Error(snippet ? `Apify HTTP ${res.status}: ${snippet}` : `Apify HTTP ${res.status}`);
    }
    const raw = await res.json();
    if (!Array.isArray(raw)) throw new Error('Apify returned non-array dataset items');
    return { raw, cost_usd: null };
  };
}

export function apifyReader(env: NodeJS.ProcessEnv = process.env): Reader {
  const callActor = apifyCaller(env);
  return (handles, since, maxItems, until) =>
    callActor({
      searchTerms: [buildQuery(handles, since, until)],
      queryType: 'Latest',
      maxItems,
    });
}

export function apifySearcher(env: NodeJS.ProcessEnv = process.env): Searcher {
  const callActor = apifyCaller(env);
  return (query, maxItems) =>
    callActor({
      searchTerms: [query],
      queryType: 'Top',
      maxItems,
    });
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

export type CrowdAccount = {
  handle: string;
  name: string;
  entity_id: string | null;
  origin: 'seed' | 'auto' | 'owner';
  status: 'active' | 'dormant';
  newest_at: Date | null;
  backfilled_to: Date | null;
  read_at: Date | null;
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
export type RunPass = ReadPass | 'topic';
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
  accountsByHandle: Map<string, CrowdAccount>;
  authorNameByHandle: Map<string, string>;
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

export function isTimeoutOrAbort(err: unknown, depth = 0): boolean {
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

export async function recordRun(
  db: Db,
  startedAt: Date,
  actor: string,
  handles: string[],
  since: Date,
  items: number,
  costUsd: number | null,
  error: string | null,
  pass: RunPass,
  usdPer1k: number = DEFAULT_X_USD_PER_1K,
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
): Promise<{ status: WindowStatus; maxStoredByHandle: Map<string, Date>; oldestReached: Date | null; didRead: boolean }> {
  const maxStoredByHandle = new Map<string, Date>();
  const batchKey = stalledBatchKey(pass, handles);
  if (ctx.stalledToday.has(batchKey)) {
    if (!ctx.loggedSkips.has(batchKey)) {
      ctx.loggedSkips.add(batchKey);
      console.log(`x: skipping stalled ${pass} batch handles=${handles.join(',')}`);
    }
    return { status: 'stalled', maxStoredByHandle, oldestReached: null, didRead: false };
  }

  let until = initialUntil;
  let prevOldestMs: number | null = null;
  let oldestReachedMs: number | null = null;
  let didRead = false;

  for (;;) {
    const budget = budgetStatus(ctx, pass);
    if (budget.left <= 0) {
      if (budget.capReason) ctx.state.capReason = budget.capReason;
      return {
        status: 'capped',
        maxStoredByHandle,
        oldestReached: oldestReachedMs !== null ? new Date(oldestReachedMs) : null,
        didRead,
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
      return { status: 'error', maxStoredByHandle, oldestReached: null, didRead: false };
    }

    ctx.state.runs++;
    ctx.state.usedToday += result.raw.length;
    ctx.state.usedThisMonth += result.raw.length;
    if (pass === 'backfill') ctx.state.backfillUsedToday += result.raw.length;

    const { posts, skipped } = parsePosts(result.raw);
    const toStore: { post: XPost; account: CrowdAccount }[] = [];
    let pageDropped = skipped.length;
    for (const post of posts) {
      const account = ctx.accountsByHandle.get(normHandle(post.handle));
      if ((post.kind === 'post' || post.kind === 'quote') && account) {
        toStore.push({ post, account });
      } else {
        pageDropped++;
      }
    }

    let pageStored = 0;
    const pageMax = new Map<string, Date>();
    const activated = new Set<string>();
    const seenAuthorNames = new Map<string, string>();
    try {
      if (toStore.length > 0) {
        await transaction(ctx.db, async (client) => {
          for (const { post, account } of toStore) {
            const authorName =
              account.name ||
              post.author.name ||
              seenAuthorNames.get(account.handle) ||
              ctx.authorNameByHandle.get(account.handle) ||
              account.handle;
            const item = postItem(post, authorName);
            const r = await insertItem(
              client,
              'x',
              itemId(item.url),
              item,
              ctx.match,
              null,
              account.entity_id,
              account.handle,
              post.likes,
            );
            if (r.inserted) {
              pageStored++;
              await upsertAuthor(client, post);
              if (post.author.name) seenAuthorNames.set(account.handle, post.author.name);
              if (account.status === 'dormant' && !activated.has(account.handle)) {
                await client.query(
                  `update x_accounts set status = 'active' where handle = $1 and status = 'dormant'`,
                  [account.handle],
                );
                activated.add(account.handle);
              }
            }
            const prev = pageMax.get(account.handle);
            if (!prev || post.created_at.getTime() > prev.getTime()) pageMax.set(account.handle, post.created_at);
          }
        });
      }
    } catch (err) {
      const msg = (err as Error).message || String(err);
      ctx.state.errors.push(msg);
      console.log(`x: failed: ${msg}`);
      await recordRun(ctx.db, startedAt, ctx.actor, handles, windowSince, result.raw.length, result.cost_usd, msg, pass, ctx.usdPer1k);
      return { status: 'error', maxStoredByHandle, oldestReached: null, didRead: false };
    }

    didRead = true;
    for (const handle of activated) {
      const account = ctx.accountsByHandle.get(handle);
      if (account) account.status = 'active';
    }
    for (const [handle, name] of seenAuthorNames) {
      ctx.authorNameByHandle.set(handle, name);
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
    for (const [handle, createdAt] of pageMax) {
      const prev = maxStoredByHandle.get(handle);
      if (!prev || createdAt.getTime() > prev.getTime()) maxStoredByHandle.set(handle, createdAt);
    }

    if (outcome !== null) {
      if (outcome === 'stalled') ctx.stalledToday.add(batchKey);
      return {
        status: outcome,
        maxStoredByHandle,
        oldestReached: outcome === 'capped' && oldestReachedMs !== null ? new Date(oldestReachedMs) : null,
        didRead,
      };
    }

    prevOldestMs = pageOldestMs!;
    until = new Date(Math.min(windowEndMs, pageOldestMs! + 1000));
  }
}

async function touchReadAt(ctx: PollContext, batch: CrowdAccount[], handles: string[]): Promise<void> {
  const readAt = new Date(ctx.now());
  await ctx.db.query(`update x_accounts set read_at = $2 where handle = any($1::text[])`, [handles, readAt]);
  for (const account of batch) account.read_at = readAt;
}

async function runFreshPass(ctx: PollContext, accounts: CrowdAccount[]): Promise<void> {
  const batches = chunkBatches(accounts);
  for (const batch of batches) {
    const batchBudget = budgetStatus(ctx, 'fresh');
    if (batchBudget.left <= 0) {
      if (batchBudget.capReason) ctx.state.capReason = batchBudget.capReason;
      break;
    }

    const readStart = ctx.now();
    const defaultSince = readStart - SEVEN_DAYS_MS;
    const handles = batch.map((a) => a.handle);
    let batchSinceMs = Math.min(...batch.map((a) => (a.newest_at ? a.newest_at.getTime() : defaultSince)));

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

      const { status, maxStoredByHandle, didRead } = await readWindow(ctx, 'fresh', handles, batchSince, windowEndMs, initialUntil);
      if (status !== 'complete') {
        if (didRead && (status === 'capped' || status === 'stalled')) {
          await touchReadAt(ctx, batch, handles);
        }
        break;
      }

      const windowFloorMs = Math.min(windowEndMs, readStart - CURSOR_LAG_MS);
      const readAt = new Date(ctx.now());
      const nextCursors = batch.map((account) => new Date(Math.max(
        windowFloorMs,
        account.newest_at?.getTime() ?? -Infinity,
        maxStoredByHandle.get(account.handle)?.getTime() ?? -Infinity,
      )));
      const wasNew = batch.map((account) => account.newest_at === null);

      await transaction(ctx.db, async (client) => {
        for (let i = 0; i < batch.length; i++) {
          const initialBackfill = wasNew[i] && batch[i].origin === 'seed' ? batchSince : null;
          await client.query(
            `update x_accounts
                set newest_at = greatest(coalesce(newest_at, $2), $2),
                    read_at = $3,
                    backfilled_to = case when newest_at is null and backfilled_to is null then $4 else backfilled_to end
              where handle = $1`,
            [batch[i].handle, nextCursors[i], readAt, initialBackfill],
          );
        }
      });
      for (let i = 0; i < batch.length; i++) {
        batch[i].newest_at = nextCursors[i];
        batch[i].read_at = readAt;
        if (wasNew[i] && batch[i].origin === 'seed') batch[i].backfilled_to = batchSince;
      }

      if (isFinalWindow) break;
      const nextSinceMs = Math.min(...batch.map((a) => a.newest_at!.getTime()));
      if (nextSinceMs <= batchSinceMs) break;
      batchSinceMs = nextSinceMs;
    }

    if (ctx.state.capReason) break;
  }
}

async function runBackfillPass(ctx: PollContext, accounts: CrowdAccount[]): Promise<void> {
  if (ctx.state.capReason) return;

  const horizonMs = ctx.now() - ctx.backfillHorizonMs;
  const candidates = accounts
    .filter((a): a is CrowdAccount & { backfilled_to: Date } =>
      a.origin === 'seed' && a.backfilled_to !== null && a.backfilled_to.getTime() > horizonMs,
    )
    .sort((a, b) => b.backfilled_to.getTime() - a.backfilled_to.getTime() || a.handle.localeCompare(b.handle));

  const batches = chunkBatches(candidates);
  for (const batch of batches) {
    const batchBudget = budgetStatus(ctx, 'backfill');
    if (batchBudget.left <= 0) {
      if (batchBudget.capReason) ctx.state.capReason = batchBudget.capReason;
      break;
    }

    const handles = batch.map((a) => a.handle);
    let floorMs = Math.max(...batch.map((a) => a.backfilled_to.getTime()));

    while (floorMs > horizonMs) {
      const windowBudget = budgetStatus(ctx, 'backfill');
      if (windowBudget.left <= 0) {
        if (windowBudget.capReason) ctx.state.capReason = windowBudget.capReason;
        break;
      }

      const windowStartMs = Math.max(horizonMs, floorMs - ctx.windowMs);
      const windowStart = new Date(windowStartMs);
      const { status, oldestReached, didRead } = await readWindow(ctx, 'backfill', handles, windowStart, floorMs, new Date(floorMs));
      const newFloor =
        status === 'complete'
          ? windowStart
          : status === 'capped' && oldestReached !== null
            ? new Date(Math.max(windowStartMs, oldestReached.getTime()))
            : null;
      if (newFloor === null) {
        if (didRead && (status === 'capped' || status === 'stalled')) {
          await touchReadAt(ctx, batch, handles);
        }
        break;
      }

      const readAt = new Date(ctx.now());
      await transaction(ctx.db, async (client) => {
        for (const account of batch) {
          await client.query(
            `update x_accounts
                set backfilled_to = least(backfilled_to, $2),
                    read_at = $3
              where handle = $1
                and backfilled_to is not null`,
            [account.handle, newFloor, readAt],
          );
        }
      });
      for (const account of batch) {
        account.backfilled_to = new Date(Math.min(account.backfilled_to.getTime(), newFloor.getTime()));
        account.read_at = readAt;
      }

      if (status !== 'complete') break;
      const nextFloorMs = Math.max(...batch.map((a) => a.backfilled_to.getTime()));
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

  await syncSeeds(db);

  const accountRows: {
    handle: string;
    name: string | null;
    entity_id: string | null;
    origin: 'seed' | 'auto' | 'owner';
    status: 'active' | 'dormant';
    newest_at: Date | null;
    backfilled_to: Date | null;
    read_at: Date | null;
    author_name: string | null;
  }[] = (await db.query(
    `select a.handle, a.name, a.entity_id, a.origin, a.status, a.newest_at, a.backfilled_to, a.read_at,
            xa.name as author_name
     from x_accounts a
     left join x_authors xa on xa.handle = a.handle
     where a.status = 'active'
        or (a.status = 'dormant' and (a.read_at is null or a.read_at < $1))
     order by a.newest_at asc nulls first, a.handle asc`,
    [todayStart],
  )).rows;

  const accounts: CrowdAccount[] = [];
  const authorNameByHandle = new Map<string, string>();
  for (const row of accountRows) {
    const handle = normHandle(row.handle);
    if (!VALID_HANDLE.test(handle)) {
      console.log(`x: skipping invalid handle for ${row.entity_id ?? row.handle}: ${JSON.stringify(row.handle)}`);
      continue;
    }
    if (row.author_name?.trim()) authorNameByHandle.set(handle, row.author_name.trim());
    accounts.push({
      handle,
      name: row.name?.trim() ?? '',
      entity_id: row.entity_id,
      origin: row.origin,
      status: row.status,
      newest_at: row.newest_at,
      backfilled_to: row.backfilled_to,
      read_at: row.read_at,
    });
  }

  if (accounts.length === 0) {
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
    accountsByHandle: new Map(accounts.map((a) => [a.handle, a])),
    authorNameByHandle,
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

  await runFreshPass(ctx, accounts);
  await runBackfillPass(ctx, accounts);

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
