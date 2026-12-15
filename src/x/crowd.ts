import type pg from 'pg';
import { transaction, type Db } from '../db/pool.ts';
import { revise, type Actor } from '../identity.ts';
import { utcMidnight, xBudget } from './budget.ts';
import type { KaitoLists } from './kaito.ts';
import { normHandle, VALID_HANDLE, type XPost } from './posts.ts';

export type QueryClient = Db | pg.PoolClient;

export const DEFAULT_X_CROWD_MAX = 1000;
const DAY_MS = 86_400_000;
const MAX_AUTO_PER_DAY = 20;
const MAX_AUTO_PER_TOPIC_PER_DAY = Math.ceil(MAX_AUTO_PER_DAY / 3);
const MIN_FOLLOWERS = 1000;
const MIN_ACCOUNT_AGE_DAYS = 90;
const DORMANT_DAYS = 30;
const READER_PRESSURE_DAYS = 3;
const READER_PRESSURE_RATIO = 0.9;

export type AccountFilterAuthor = {
  followers: number | null;
  automated: boolean | null;
  created_at: Date | null;
};

export function passesAccountFilter(author: AccountFilterAuthor, now: number | Date = Date.now()): boolean {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  if (author.automated === true) return false;
  if (author.followers === null || author.followers < MIN_FOLLOWERS) return false;
  if (author.created_at === null) return false;
  return author.created_at.getTime() <= nowMs - MIN_ACCOUNT_AGE_DAYS * DAY_MS;
}

export type CrowdRow = {
  handle: string;
  origin: 'seed' | 'auto' | 'owner';
  status: 'active' | 'dormant' | 'removed';
  added_at: Date;
  added_reason: string | null;
};

type CandidateRow = {
  handle: string;
  url: string;
  likes: number | null;
  topic_id: string;
  author_name: string | null;
  followers: number | null;
  automated: boolean | null;
  author_created_at: Date | null;
  account_status: string | null;
};

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer >= ${min}, got ${env[key]}`);
  return n;
}

function parseTopicFromReason(reason: string | null): string | null {
  if (!reason) return null;
  const m = reason.match(/^topic (\S+): /);
  return m ? m[1] : null;
}

export async function upsertAuthor(client: QueryClient, post: XPost): Promise<void> {
  const handle = normHandle(post.handle);
  if (!handle) return;
  await client.query(
    `insert into x_authors (handle, name, followers, automated, created_at, avatar_url, seen_at)
     values ($1, $2, $3, $4, $5, $6, now())
     on conflict (handle) do update set
       name = coalesce(excluded.name, x_authors.name),
       followers = coalesce(excluded.followers, x_authors.followers),
       automated = excluded.automated,
       created_at = coalesce(excluded.created_at, x_authors.created_at),
       avatar_url = coalesce(excluded.avatar_url, x_authors.avatar_url),
       seen_at = now()`,
    [handle, post.author.name || null, post.author.followers, post.author.automated, post.author.created_at, post.author.avatar_url ?? null],
  );
}

export async function syncSeeds(db: QueryClient): Promise<number> {
  const { rows } = await db.query<{ id: string; name: string; handle: string }>(
    `select id, name, meta->>'x_handle' as handle
     from entities
     where type = 'person'
       and meta->>'follow' = 'true'
       and nullif(btrim(meta->>'x_handle'), '') is not null
     order by id asc`,
  );

  const handles: string[] = [];
  const names: string[] = [];
  const entityIds: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const handle = normHandle(row.handle);
    if (!VALID_HANDLE.test(handle)) {
      console.log(`x: skipping invalid handle for ${row.id}: ${JSON.stringify(row.handle)}`);
      continue;
    }
    if (seen.has(handle)) continue;
    seen.add(handle);
    handles.push(handle);
    names.push(row.name);
    entityIds.push(row.id);
  }
  if (handles.length === 0) return 0;

  const res = await db.query(
    `insert into x_accounts (handle, name, entity_id, origin)
     select h, n, e, 'seed'
     from unnest($1::text[], $2::text[], $3::text[]) as t(h, n, e)
     on conflict (handle) do nothing`,
    [handles, names, entityIds],
  );
  return res.rowCount ?? 0;
}

async function readerUnderPressure(db: Db, todayStart: Date, env: NodeJS.ProcessEnv): Promise<boolean> {
  const budget = xBudget(env);
  const share = Math.floor(budget.dailyItems * budget.readerShare);
  const threshold = READER_PRESSURE_RATIO * share;
  const windowStart = new Date(todayStart.getTime() - READER_PRESSURE_DAYS * DAY_MS);

  const { rows } = await db.query<{ day: string; n: number }>(
    `select to_char(started_at at time zone 'UTC', 'YYYY-MM-DD') as day,
            coalesce(sum(items), 0)::int as n
     from x_runs
     where pass in ('fresh', 'backfill')
       and started_at >= $1
       and started_at < $2
     group by 1`,
    [windowStart, todayStart],
  );
  const byDay = new Map(rows.map((r) => [r.day, r.n]));
  for (let k = 1; k <= READER_PRESSURE_DAYS; k++) {
    const dayKey = new Date(todayStart.getTime() - k * DAY_MS).toISOString().slice(0, 10);
    if ((byDay.get(dayKey) ?? 0) < threshold) return false;
  }
  return true;
}

export async function growCrowd(
  db: Db,
  opts?: { now?: () => number; env?: NodeJS.ProcessEnv; loadKaito?: () => Promise<KaitoLists | null> },
): Promise<{ added: string[]; skipped: number }> {
  const now = opts?.now ?? Date.now;
  const env = opts?.env ?? process.env;
  const nowMs = now();
  const todayStart = utcMidnight(nowMs);
  const crowdMax = envInt(env, 'FIBER_X_CROWD_MAX', DEFAULT_X_CROWD_MAX, 0);

  let activeCount: number = (
    await db.query<{ n: number }>(`select count(*)::int as n from x_accounts where status = 'active'`)
  ).rows[0].n;
  if (activeCount >= crowdMax) return { added: [], skipped: 0 };

  if (await readerUnderPressure(db, todayStart, env)) {
    return { added: [], skipped: 0 };
  }

  const autoTodayRows = (
    await db.query<{ added_reason: string | null }>(
      `select added_reason
       from x_accounts
       where origin = 'auto'
         and added_at >= $1`,
      [todayStart],
    )
  ).rows;

  let addedToday = autoTodayRows.length;
  if (addedToday >= MAX_AUTO_PER_DAY) return { added: [], skipped: 0 };

  const topicCounts = new Map<string, number>();
  for (const row of autoTodayRows) {
    const topicId = parseTopicFromReason(row.added_reason);
    if (topicId) topicCounts.set(topicId, (topicCounts.get(topicId) ?? 0) + 1);
  }

  const rows = (
    await db.query<CandidateRow>(
      `with topic_items as (
         select
           lower(regexp_replace(btrim(i.x_handle), '^@', '')) as handle,
           i.id as item_id,
           i.url,
           i.likes,
           min(e.id) as topic_id
         from items i
         join item_mentions im on im.item_id = i.id
         join entities e on e.id = im.entity_id
         where i.source_id = 'x'
           and i.ingested_at >= $1
           and i.x_handle is not null
           and e.type = 'topic'
           and coalesce(e.meta->>'status', '') <> 'retracted'
         group by i.id, i.x_handle, i.url, i.likes
       ),
       best_per_handle as (
         select distinct on (handle)
           handle,
           item_id,
           url,
           likes,
           topic_id
         from topic_items
         order by handle, likes desc nulls last, item_id asc
       )
       select
         b.handle,
         b.url,
         b.likes,
         b.topic_id,
         a.name as author_name,
         a.followers,
         a.automated,
         a.created_at as author_created_at,
         xa.status as account_status
       from best_per_handle b
       left join x_authors a on a.handle = b.handle
       left join x_accounts xa on xa.handle = b.handle
       where xa.handle is null or xa.status = 'removed'
       order by b.likes desc nulls last, b.handle asc`,
      [todayStart],
    )
  ).rows;
  const kaito = rows.length > 0 && opts?.loadKaito ? await opts.loadKaito() : null;
  const candidates = kaito
    ? rows.filter((c) => kaito.vc.has(c.handle)).concat(rows.filter((c) => !kaito.vc.has(c.handle)))
    : rows;

  const added: string[] = [];
  let skipped = 0;
  const addedAt = new Date(nowMs);

  for (const c of candidates) {
    if (addedToday >= MAX_AUTO_PER_DAY || activeCount >= crowdMax) break;

    const passesFilter =
      VALID_HANDLE.test(c.handle) &&
      c.account_status !== 'removed' &&
      !kaito?.brand.has(c.handle) &&
      passesAccountFilter(
        { followers: c.followers, automated: c.automated, created_at: c.author_created_at },
        nowMs,
      );

    if (!passesFilter) {
      skipped++;
      continue;
    }

    const topicCount = topicCounts.get(c.topic_id) ?? 0;
    if (topicCount >= MAX_AUTO_PER_TOPIC_PER_DAY) {
      skipped++;
      continue;
    }

    const res = await db.query(
      `insert into x_accounts (handle, name, followers, origin, status, added_at, added_reason, newest_at)
       values ($1, $2, $3, 'auto', 'active', $4, $5, $4)
       on conflict (handle) do nothing
       returning handle`,
      [c.handle, c.author_name ?? null, c.followers, addedAt, `topic ${c.topic_id}: ${c.url}`],
    );
    if (res.rowCount === 1) {
      added.push(c.handle);
      addedToday++;
      activeCount++;
      topicCounts.set(c.topic_id, topicCount + 1);
    }
  }

  return { added, skipped };
}

export async function markDormant(db: QueryClient, now: number = Date.now()): Promise<number> {
  const cutoff = new Date(now - DORMANT_DAYS * DAY_MS);
  const res = await db.query(
    `update x_accounts a
     set status = 'dormant'
     where a.status = 'active'
       and coalesce(
         (select max(coalesce(i.published_at, i.ingested_at))
          from items i
          where i.source_id = 'x'
            and i.x_handle = a.handle),
         a.added_at
       ) < $1`,
    [cutoff],
  );
  return res.rowCount ?? 0;
}

export async function addAccount(
  db: Db,
  handle: string,
  a: Actor,
  opts?: { now?: () => number },
): Promise<{ handle: string; revisionId: string }> {
  const h = normHandle(handle);
  if (!VALID_HANDLE.test(h)) throw new Error(`add: invalid handle ${JSON.stringify(handle)}`);
  const addedAt = new Date((opts?.now ?? Date.now)());

  return transaction(db, async (tx) => {
    const existing = (
      await tx.query<{ origin: string; status: string; added_reason: string | null }>(
        `select origin, status, added_reason from x_accounts where handle = $1 for update`,
        [h],
      )
    ).rows[0];

    if (existing?.status === 'active') {
      throw new Error(`add: @${h} is already active`);
    }

    const after = { status: 'active', origin: 'owner', added_reason: a.reason };
    let before: { status: string; origin: string; added_reason: string | null } | null = null;

    if (!existing) {
      await tx.query(
        `insert into x_accounts (handle, origin, status, added_reason, added_at, newest_at)
         values ($1, 'owner', 'active', $2, $3, $3)`,
        [h, a.reason, addedAt],
      );
    } else {
      before = {
        status: existing.status,
        origin: existing.origin,
        added_reason: existing.added_reason,
      };
      await tx.query(
        `update x_accounts
         set status = 'active', origin = 'owner', added_reason = $2
         where handle = $1`,
        [h, a.reason],
      );
    }

    const revisionId = await revise(tx, a, 'add_x_account', 'x_accounts', h, before, after);
    return { handle: h, revisionId };
  });
}

export async function removeAccount(
  db: Db,
  handle: string,
  a: Actor,
): Promise<{ handle: string; revisionId: string }> {
  const h = normHandle(handle);
  if (!VALID_HANDLE.test(h)) throw new Error(`remove: invalid handle ${JSON.stringify(handle)}`);

  return transaction(db, async (tx) => {
    const existing = (
      await tx.query<{ origin: string; status: string }>(
        `select origin, status from x_accounts where handle = $1 for update`,
        [h],
      )
    ).rows[0];

    if (!existing) throw new Error(`remove: no x_account @${h}`);
    if (existing.status === 'removed') throw new Error(`remove: @${h} is already removed`);

    const before = { status: existing.status, origin: existing.origin };
    const after = { status: 'removed', origin: existing.origin };

    await tx.query(`update x_accounts set status = 'removed' where handle = $1`, [h]);

    const revisionId = await revise(tx, a, 'remove_x_account', 'x_accounts', h, before, after);
    return { handle: h, revisionId };
  });
}

export async function listCrowd(db: QueryClient): Promise<CrowdRow[]> {
  const { rows } = await db.query<CrowdRow>(
    `select handle, origin, status, added_at, added_reason
     from x_accounts
     order by
       case status when 'active' then 0 when 'dormant' then 1 else 2 end,
       added_at desc,
       handle asc`,
  );
  return rows;
}
