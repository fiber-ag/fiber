import { transaction, type Db } from '../db/pool.ts';
import { insertItem, markPolled } from '../poll.ts';
import { loadAliases } from '../registry.ts';
import { itemId } from '../rss.ts';
import { buildMatcher } from '../triage.ts';
import { normHandle, parsePosts, postItem, type XPost } from './posts.ts';

export const DEFAULT_X_ACTOR = 'kaitoeasyapi~twitter-x-data-tweet-scraper-pay-per-result-cheapest';
export const DEFAULT_X_DAILY_MAX = 5000;
export const DEFAULT_X_RUN_MAX = 50;
export const DEFAULT_X_WINDOW_DAYS = 7;

const MAX_BATCH_HANDLES = 15;
const MAX_QUERY_LEN = 500;
const DAY_MS = 86_400_000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const NINETY_DAYS_MS = 90 * DAY_MS;
const CURSOR_LAG_MS = 3_600_000;
const DUMMY_TIME = new Date(0);
const APIFY_TIMEOUT_MS = 180_000;
const VALID_HANDLE = /^[a-z0-9_]{1,15}$/;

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

function utcMidnight(ms: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

type FollowedPerson = {
  id: string;
  name: string;
  handle: string;
  newest_at: Date | null;
  backfilled_to: Date | null;
};

type PollState = {
  usedToday: number;
  runs: number;
  stored: number;
  dropped: number;
  capped: boolean;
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
  runMax: number;
  windowMs: number;
  match: ReturnType<typeof buildMatcher>;
  followedByHandle: Map<string, FollowedPerson>;
  stalledToday: Set<string>;
  loggedSkips: Set<string>;
  state: PollState;
};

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
) {
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [startedAt, actor, handles, since, items, costUsd, error],
  );
}

async function readWindow(
  ctx: PollContext,
  pass: ReadPass,
  handles: string[],
  windowSince: Date,
  windowEndMs: number,
  initialUntil: Date | undefined,
): Promise<{ status: WindowStatus; maxStoredByEntity: Map<string, Date> }> {
  const maxStoredByEntity = new Map<string, Date>();
  const batchKey = stalledBatchKey(pass, handles);
  if (ctx.stalledToday.has(batchKey)) {
    if (!ctx.loggedSkips.has(batchKey)) {
      ctx.loggedSkips.add(batchKey);
      console.log(`x: skipping stalled ${pass} batch handles=${handles.join(',')}`);
    }
    return { status: 'stalled', maxStoredByEntity };
  }

  let until = initialUntil;
  let prevOldestMs: number | null = null;

  for (;;) {
    const left = ctx.dailyMax - ctx.state.usedToday;
    if (left <= 0) {
      ctx.state.capped = true;
      return { status: 'capped', maxStoredByEntity };
    }
    const n = Math.min(ctx.runMax, left);
    const startedAt = new Date(ctx.now());

    let result: { raw: unknown[]; cost_usd: number | null };
    try {
      result = await ctx.read(handles, windowSince, n, until);
    } catch (err) {
      const msg = (err as Error).message || String(err);
      ctx.state.runs++;
      ctx.state.errors.push(msg);
      console.log(`x: failed: ${msg}`);
      await recordRun(ctx.db, startedAt, ctx.actor, handles, windowSince, 0, null, msg);
      return { status: 'error', maxStoredByEntity };
    }

    ctx.state.runs++;
    ctx.state.usedToday += result.raw.length;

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
      await recordRun(ctx.db, startedAt, ctx.actor, handles, windowSince, result.raw.length, result.cost_usd, msg);
      return { status: 'error', maxStoredByEntity };
    }

    let outcome: WindowStatus | null = null;
    let oldestMs: number | null = null;
    if (result.raw.length < n) {
      outcome = 'complete';
    } else if (ctx.dailyMax - ctx.state.usedToday <= 0) {
      ctx.state.capped = true;
      outcome = 'capped';
    } else if (posts.length === 0) {
      outcome = 'stalled';
    } else {
      oldestMs = Math.min(...posts.map((p) => p.created_at.getTime()));
      if (prevOldestMs !== null && oldestMs >= prevOldestMs) {
        outcome = 'stalled';
      }
    }

    const runError = outcome === 'stalled' ? `stalled:${pass}` : null;
    await recordRun(ctx.db, startedAt, ctx.actor, handles, windowSince, result.raw.length, result.cost_usd, runError);
    ctx.state.stored += pageStored;
    ctx.state.dropped += pageDropped;
    for (const [entityId, createdAt] of pageMax) {
      const prev = maxStoredByEntity.get(entityId);
      if (!prev || createdAt.getTime() > prev.getTime()) maxStoredByEntity.set(entityId, createdAt);
    }

    if (outcome !== null) {
      if (outcome === 'stalled') ctx.stalledToday.add(batchKey);
      return { status: outcome, maxStoredByEntity };
    }

    prevOldestMs = oldestMs!;
    until = new Date(Math.min(windowEndMs, oldestMs! + 1000));
  }
}

async function runFreshPass(ctx: PollContext, followed: FollowedPerson[]): Promise<void> {
  const batches = chunkBatches(followed);
  for (const batch of batches) {
    if (ctx.dailyMax - ctx.state.usedToday <= 0) {
      ctx.state.capped = true;
      break;
    }

    const readStart = ctx.now();
    const defaultSince = readStart - SEVEN_DAYS_MS;
    const handles = batch.map((p) => p.handle);
    let batchSinceMs = Math.min(...batch.map((p) => (p.newest_at ? p.newest_at.getTime() : defaultSince)));

    for (;;) {
      if (ctx.dailyMax - ctx.state.usedToday <= 0) {
        ctx.state.capped = true;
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

    if (ctx.state.capped) break;
  }
}

async function runBackfillPass(ctx: PollContext, followed: FollowedPerson[]): Promise<void> {
  if (ctx.state.capped) return;

  const horizonMs = ctx.now() - NINETY_DAYS_MS;
  const candidates = followed
    .filter((p): p is FollowedPerson & { backfilled_to: Date } =>
      p.backfilled_to !== null && p.backfilled_to.getTime() > horizonMs,
    )
    .sort((a, b) => b.backfilled_to.getTime() - a.backfilled_to.getTime() || a.id.localeCompare(b.id));

  const batches = chunkBatches(candidates);
  for (const batch of batches) {
    if (ctx.dailyMax - ctx.state.usedToday <= 0) {
      ctx.state.capped = true;
      break;
    }

    const handles = batch.map((p) => p.handle);
    let floorMs = Math.max(...batch.map((p) => p.backfilled_to.getTime()));

    while (floorMs > horizonMs) {
      if (ctx.dailyMax - ctx.state.usedToday <= 0) {
        ctx.state.capped = true;
        break;
      }

      const windowStartMs = Math.max(horizonMs, floorMs - ctx.windowMs);
      const windowStart = new Date(windowStartMs);
      const { status } = await readWindow(ctx, 'backfill', handles, windowStart, floorMs, new Date(floorMs));
      if (status !== 'complete') break;

      const readAt = new Date(ctx.now());
      await transaction(ctx.db, async (client) => {
        for (const person of batch) {
          await client.query(
            `update x_cursors
                set backfilled_to = least(backfilled_to, $2),
                    read_at = $3
              where entity_id = $1
                and backfilled_to is not null`,
            [person.id, windowStart, readAt],
          );
        }
      });
      for (const person of batch) {
        person.backfilled_to = new Date(Math.min(person.backfilled_to.getTime(), windowStartMs));
      }

      const nextFloorMs = Math.max(...batch.map((p) => p.backfilled_to.getTime()));
      if (nextFloorMs >= floorMs) break;
      floorMs = nextFloorMs;
    }

    if (ctx.state.capped) break;
  }
}

export async function pollX(
  db: Db,
  opts?: { read?: Reader; now?: () => number; env?: NodeJS.ProcessEnv },
): Promise<{ runs: number; stored: number; dropped: number; capped: boolean }> {
  const now = opts?.now ?? Date.now;
  const env = opts?.env ?? process.env;
  const actor = env.FIBER_X_ACTOR?.trim() || DEFAULT_X_ACTOR;
  const dailyMax = envInt(env, 'FIBER_X_DAILY_MAX', DEFAULT_X_DAILY_MAX, 0);
  const runMax = envInt(env, 'FIBER_X_RUN_MAX', DEFAULT_X_RUN_MAX, 1);
  const windowMs = envInt(env, 'FIBER_X_WINDOW_DAYS', DEFAULT_X_WINDOW_DAYS, 1) * DAY_MS;

  const todayStart = utcMidnight(now());
  const usedToday: number = (await db.query(
    `select coalesce(sum(items), 0)::int as used from x_runs where started_at >= $1`,
    [todayStart],
  )).rows[0].used;

  if (usedToday >= dailyMax) {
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

  const stalledRows: { error: string; handles: string[] }[] = (await db.query(
    `select error, handles from x_runs where started_at >= $1 and error in ('stalled:fresh', 'stalled:backfill')`,
    [todayStart],
  )).rows;

  const ctx: PollContext = {
    db,
    read: opts?.read ?? apifyReader(env),
    now,
    actor,
    dailyMax,
    runMax,
    windowMs,
    match: buildMatcher(await loadAliases(db)),
    followedByHandle: new Map(followed.map((p) => [p.handle, p])),
    stalledToday: new Set(
      stalledRows.map((r) => stalledBatchKey(r.error === 'stalled:fresh' ? 'fresh' : 'backfill', r.handles)),
    ),
    loggedSkips: new Set(),
    state: { usedToday, runs: 0, stored: 0, dropped: 0, capped: false, errors: [] },
  };

  await runFreshPass(ctx, followed);
  await runBackfillPass(ctx, followed);

  await markPolled(db, 'x', ctx.state.capped ? 'daily cap reached' : (ctx.state.errors[0] ?? null));
  return {
    runs: ctx.state.runs,
    stored: ctx.state.stored,
    dropped: ctx.state.dropped,
    capped: ctx.state.capped,
  };
}
