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
};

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

  let usedToday: number = (await db.query(
    `select coalesce(sum(items), 0)::int as used from x_runs where started_at >= $1`,
    [utcMidnight(now())],
  )).rows[0].used;

  if (usedToday >= dailyMax) {
    await markPolled(db, 'x', 'daily cap reached');
    return { runs: 0, stored: 0, dropped: 0, capped: true };
  }

  const followedRows: { id: string; name: string; handle: string; newest_at: Date | null }[] = (await db.query(
    `select e.id, e.name, e.meta->>'x_handle' as handle, c.newest_at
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
    followed.push({ id: row.id, name: row.name, handle, newest_at: row.newest_at });
  }

  if (followed.length === 0) {
    await markPolled(db, 'x', null);
    return { runs: 0, stored: 0, dropped: 0, capped: false };
  }

  const read = opts?.read ?? apifyReader(env);
  const match = buildMatcher(await loadAliases(db));
  const followedByHandle = new Map(followed.map((p) => [p.handle, p]));
  const batches = chunkBatches(followed);

  let runs = 0;
  let stored = 0;
  let dropped = 0;
  let capped = false;
  const errors: string[] = [];

  for (const batch of batches) {
    if (dailyMax - usedToday <= 0) {
      capped = true;
      break;
    }

    const readStart = now();
    const defaultSince = readStart - NINETY_DAYS_MS;
    const handles = batch.map((p) => p.handle);
    let batchSinceMs = Math.min(...batch.map((p) => (p.newest_at ? p.newest_at.getTime() : defaultSince)));

    for (;;) {
      if (dailyMax - usedToday <= 0) {
        capped = true;
        break;
      }

      const batchSince = new Date(batchSinceMs);
      const windowEndMs = Math.min(readStart, batchSinceMs + windowMs);
      const isFinalWindow = windowEndMs >= readStart;
      const maxStoredByEntity = new Map<string, Date>();

      let until: Date | undefined = windowEndMs < readStart ? new Date(windowEndMs) : undefined;
      let prevOldestMs: number | null = null;
      let complete = false;

      for (;;) {
        const left = dailyMax - usedToday;
        if (left <= 0) {
          capped = true;
          complete = false;
          break;
        }
        const n = Math.min(runMax, left);
        const startedAt = new Date(now());

        let result: { raw: unknown[]; cost_usd: number | null };
        try {
          result = await read(handles, batchSince, n, until);
        } catch (err) {
          const msg = (err as Error).message || String(err);
          runs++;
          errors.push(msg);
          console.log(`x: failed: ${msg}`);
          await recordRun(db, startedAt, actor, handles, batchSince, 0, null, msg);
          complete = false;
          break;
        }

        runs++;
        usedToday += result.raw.length;

        const { posts, skipped } = parsePosts(result.raw);
        const toStore: { post: XPost; author: FollowedPerson }[] = [];
        let pageDropped = skipped.length;
        for (const post of posts) {
          const author = followedByHandle.get(normHandle(post.handle));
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
            await transaction(db, async (client) => {
              for (const { post, author } of toStore) {
                const item = postItem(post, author.name);
                const r = await insertItem(client, 'x', itemId(item.url), item, match, null, author.id);
                if (r.inserted) pageStored++;
                const prev = pageMax.get(author.id);
                if (!prev || post.created_at.getTime() > prev.getTime()) pageMax.set(author.id, post.created_at);
              }
            });
          }
        } catch (err) {
          const msg = (err as Error).message || String(err);
          errors.push(msg);
          console.log(`x: failed: ${msg}`);
          await recordRun(db, startedAt, actor, handles, batchSince, result.raw.length, result.cost_usd, msg);
          complete = false;
          break;
        }

        await recordRun(db, startedAt, actor, handles, batchSince, result.raw.length, result.cost_usd, null);
        stored += pageStored;
        dropped += pageDropped;
        for (const [entityId, createdAt] of pageMax) {
          const prev = maxStoredByEntity.get(entityId);
          if (!prev || createdAt.getTime() > prev.getTime()) maxStoredByEntity.set(entityId, createdAt);
        }

        if (result.raw.length < n) {
          complete = true;
          break;
        }

        if (dailyMax - usedToday <= 0) {
          capped = true;
          complete = false;
          break;
        }

        if (posts.length === 0) {
          complete = false;
          break;
        }

        const oldestMs = Math.min(...posts.map((p) => p.created_at.getTime()));
        if (prevOldestMs !== null && oldestMs >= prevOldestMs) {
          complete = false;
          break;
        }

        prevOldestMs = oldestMs;
        until = new Date(Math.min(windowEndMs, oldestMs + 1000));
      }

      if (!complete) break;

      const windowFloorMs = Math.min(windowEndMs, readStart - CURSOR_LAG_MS);
      const readAt = new Date(now());
      const nextCursors = batch.map((person) => new Date(Math.max(
        windowFloorMs,
        person.newest_at?.getTime() ?? -Infinity,
        maxStoredByEntity.get(person.id)?.getTime() ?? -Infinity,
      )));
      await transaction(db, async (client) => {
        for (let i = 0; i < batch.length; i++) {
          await client.query(
            `insert into x_cursors (entity_id, newest_at, read_at)
             values ($1, $2, $3)
             on conflict (entity_id) do update
               set newest_at = greatest(x_cursors.newest_at, excluded.newest_at),
                   read_at = excluded.read_at`,
            [batch[i].id, nextCursors[i], readAt],
          );
        }
      });
      for (let i = 0; i < batch.length; i++) batch[i].newest_at = nextCursors[i];

      if (isFinalWindow) break;
      const nextSinceMs = Math.min(...batch.map((p) => p.newest_at!.getTime()));
      if (nextSinceMs <= batchSinceMs) break;
      batchSinceMs = nextSinceMs;
    }

    if (capped) break;
  }

  await markPolled(db, 'x', capped ? 'daily cap reached' : (errors[0] ?? null));
  return { runs, stored, dropped, capped };
}
