// The X page: every post, topic search, crowd account and Apify run the X pipeline has made. Every query takes its Db.
import type { Db } from "./box.ts";

export const X_PAGE = 50;
export const X_TABS = ["topics", "posts", "people", "spend"] as const;
export type XTab = (typeof X_TABS)[number];

/** Where a post sits in the pipeline: dropped at triage, waiting for an episode, or read for claims. */
export type PostStage = "out" | "waiting" | "read";
export type XPostRow = {
  id: string;
  url: string;
  handle: string;
  name: string | null;
  body: string;
  likes: number | null;
  publishedAt: string | null;
  ingestedAt: string;
  /** In the crowd when it was listed: read on the crowd schedule, not only found by a topic search. */
  crowd: boolean;
  authorId: string | null;
  stage: PostStage;
  claims: number;
  topics: { id: string; name: string }[];
};

export type PostFilter = { q: string | null; handle: string | null; topic: string | null; stage: PostStage | null };

export async function listPosts(db: Db, f: PostFilter, limit: number): Promise<{ posts: XPostRow[]; total: number; more: boolean }> {
  const where = [`i.x_handle is not null`];
  const args: unknown[] = [];
  const arg = (v: unknown) => `$${args.push(v)}`;
  if (f.q) where.push(`i.body ilike ${arg(`%${f.q.replace(/[\\%_]/g, "\\$&")}%`)}`);
  if (f.handle) where.push(`i.x_handle = ${arg(f.handle.toLowerCase())}`);
  if (f.topic) where.push(`exists (select 1 from item_mentions m where m.item_id = i.id and m.entity_id = ${arg(f.topic)})`);
  if (f.stage === "out") where.push(`i.triage = 'out'`);
  if (f.stage === "waiting") where.push(`i.triage = 'in' and not exists (select 1 from episode_items ei where ei.item_id = i.id)`);
  if (f.stage === "read") where.push(`exists (select 1 from episode_items ei where ei.item_id = i.id)`);
  const cond = where.join(" and ");

  const total = (await db.query(`select count(*)::int as n from items i where ${cond}`, args)).rows[0].n as number;
  const rows = (
    await db.query(
      `select i.id, i.url, i.x_handle as handle, coalesce(a.name, xa.name, au.name) as name, i.body, i.likes,
              i.published_at, i.ingested_at, i.triage, i.author_id,
              (a.handle is not null and a.status <> 'removed') as crowd,
              exists (select 1 from episode_items ei where ei.item_id = i.id) as read,
              (select count(distinct ed.src_id)::int
                 from episode_items ei
                 join spans s on s.episode_id = ei.episode_id and s.text = i.body
                 join edges ed on ed.rel = 'evidenced_by' and ed.dst_kind = 'span' and ed.dst_id = s.id::text and ed.retracted_at is null
                 join claims c on c.id::text = ed.src_id and c.status = 'live'
                where ei.item_id = i.id) as claims,
              coalesce((select json_agg(json_build_object('id', e.id, 'name', e.name) order by e.name)
                 from item_mentions m join entities e on e.id = m.entity_id
                where m.item_id = i.id and e.type = 'topic'), '[]') as topics
         from items i
         left join x_accounts a on a.handle = i.x_handle
         left join x_authors xa on xa.handle = i.x_handle
         left join entities au on au.id = i.author_id
        where ${cond}
        order by coalesce(i.published_at, i.ingested_at) desc, i.id
        limit ${arg(limit + 1)}`,
      args,
    )
  ).rows;
  return {
    total,
    more: rows.length > limit,
    posts: rows.slice(0, limit).map((r) => ({
      id: r.id,
      url: r.url,
      handle: r.handle,
      name: r.name,
      body: r.body,
      likes: r.likes,
      publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
      ingestedAt: new Date(r.ingested_at).toISOString(),
      crowd: r.crowd,
      authorId: r.author_id,
      stage: r.read ? "read" : r.triage === "out" ? "out" : "waiting",
      claims: r.claims,
      topics: r.topics,
    })),
  };
}

export type XTopicRow = {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  posts24h: number;
  posts7d: number;
  authors7d: number;
  lastSearchAt: string | null;
  lastSearchItems: number | null;
  lastSearchError: string | null;
  searches: number;
};

/** Every live topic with X posts or a topic search, busiest first. */
export async function listTopics(db: Db): Promise<XTopicRow[]> {
  const { rows } = await db.query(
    `with posts as (
       select m.entity_id,
              count(*) filter (where coalesce(i.published_at, i.ingested_at) >= now() - interval '24 hours')::int as posts24h,
              count(*) filter (where coalesce(i.published_at, i.ingested_at) >= now() - interval '7 days')::int as posts7d,
              count(distinct i.x_handle) filter (where coalesce(i.published_at, i.ingested_at) >= now() - interval '7 days')::int as authors7d
         from item_mentions m join items i on i.id = m.item_id
        where i.x_handle is not null
        group by m.entity_id
     ), runs as (
       select substr(handles[1], 7) as entity_id, count(*)::int as searches,
              (array_agg(started_at order by started_at desc))[1] as last_at,
              (array_agg(items order by started_at desc))[1] as last_items,
              (array_agg(error order by started_at desc))[1] as last_error
         from x_runs where pass = 'topic' and handles[1] like 'topic:%'
        group by 1
     )
     select e.id, e.name, coalesce(e.meta->>'status', 'live') as status, e.created_at,
            coalesce(p.posts24h, 0) as posts24h, coalesce(p.posts7d, 0) as posts7d, coalesce(p.authors7d, 0) as authors7d,
            r.last_at, r.last_items, r.last_error, coalesce(r.searches, 0) as searches
       from entities e
       left join posts p on p.entity_id = e.id
       left join runs r on r.entity_id = e.id
      where e.type = 'topic' and (p.entity_id is not null or r.entity_id is not null)
      order by coalesce(p.posts24h, 0) desc, coalesce(p.posts7d, 0) desc, e.name`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    status: r.status,
    createdAt: new Date(r.created_at).toISOString(),
    posts24h: r.posts24h,
    posts7d: r.posts7d,
    authors7d: r.authors7d,
    lastSearchAt: r.last_at ? new Date(r.last_at).toISOString() : null,
    lastSearchItems: r.last_items,
    lastSearchError: r.last_error,
    searches: r.searches,
  }));
}

export type CrowdRow = {
  handle: string;
  name: string | null;
  followers: number | null;
  origin: "seed" | "auto" | "owner";
  status: "active" | "dormant" | "removed";
  entityId: string | null;
  addedAt: string;
  addedReason: string | null;
  readAt: string | null;
  posts: number;
  lastPostAt: string | null;
  claims: number;
};
export type CrowdFilter = { status: CrowdRow["status"] | null; origin: CrowdRow["origin"] | null };

export async function listCrowd(db: Db, f: CrowdFilter): Promise<CrowdRow[]> {
  const where = ["true"];
  const args: unknown[] = [];
  if (f.status) where.push(`a.status = $${args.push(f.status)}`);
  if (f.origin) where.push(`a.origin = $${args.push(f.origin)}`);
  const { rows } = await db.query(
    `select a.handle, a.name, coalesce(a.followers, xa.followers) as followers, a.origin, a.status, a.entity_id,
            a.added_at, a.added_reason, a.read_at,
            coalesce(p.n, 0) as posts, p.last_at,
            (select count(*)::int from edges ed join claims c on c.id::text = ed.dst_id and c.status = 'live'
              where ed.rel = 'voices' and ed.src_kind = 'entity' and ed.src_id = a.entity_id and ed.retracted_at is null) as claims
       from x_accounts a
       left join x_authors xa on xa.handle = a.handle
       left join lateral (
         select count(*)::int as n, max(coalesce(i.published_at, i.ingested_at)) as last_at from items i where i.x_handle = a.handle
       ) p on true
      where ${where.join(" and ")}
      order by a.status = 'removed', a.added_at desc, a.handle`,
    args,
  );
  return rows.map((r) => ({
    handle: r.handle,
    name: r.name,
    followers: r.followers,
    origin: r.origin,
    status: r.status,
    entityId: r.entity_id,
    addedAt: new Date(r.added_at).toISOString(),
    addedReason: r.added_reason,
    readAt: r.read_at ? new Date(r.read_at).toISOString() : null,
    posts: r.posts,
    lastPostAt: r.last_at ? new Date(r.last_at).toISOString() : null,
    claims: r.claims,
  }));
}

export type RunRow = {
  id: number;
  startedAt: string;
  pass: string;
  target: string;
  accounts: number;
  items: number;
  costUsd: number | null;
  error: string | null;
};
export type UsageRow = { checkedAt: string; actualUsd: number | null; estimatedUsd: number | null; warning: string | null };
export type Spend = { todayItems: number; todayUsd: number; monthItems: number; monthUsd: number };

export async function listRuns(db: Db, limit: number): Promise<{ runs: RunRow[]; more: boolean; usage: UsageRow[]; spend: Spend }> {
  const [runs, usage, spend] = await Promise.all([
    db.query(
      `select id, started_at, coalesce(pass, 'fresh') as pass, handles, items, cost_usd::float8 as cost_usd, error
         from x_runs order by started_at desc, id desc limit $1`,
      [limit + 1],
    ),
    db.query(
      `select checked_at, actual_usd::float8 as actual_usd, estimated_usd::float8 as estimated_usd, warning
         from x_usage_checks order by checked_at desc limit 10`,
    ),
    db.query(
      `select coalesce(sum(items) filter (where started_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'), 0)::int as today_items,
              coalesce(sum(cost_usd) filter (where started_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'), 0)::float8 as today_usd,
              coalesce(sum(items), 0)::int as month_items,
              coalesce(sum(cost_usd), 0)::float8 as month_usd
         from x_runs where started_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'`,
    ),
  ]);
  const s = spend.rows[0];
  return {
    more: runs.rows.length > limit,
    runs: runs.rows.slice(0, limit).map((r) => {
      const handles: string[] = r.handles ?? [];
      const topic = handles.length === 1 && handles[0].startsWith("topic:") ? handles[0].slice(6) : null;
      return {
        id: Number(r.id),
        startedAt: new Date(r.started_at).toISOString(),
        pass: r.pass,
        target: topic ?? (handles.length ? handles.slice(0, 3).map((h) => `@${h}`).join(" ") + (handles.length > 3 ? ` +${handles.length - 3}` : "") : "—"),
        accounts: topic ? 0 : handles.length,
        items: r.items,
        costUsd: r.cost_usd,
        error: r.error,
      };
    }),
    usage: usage.rows.map((r) => ({
      checkedAt: new Date(r.checked_at).toISOString(),
      actualUsd: r.actual_usd,
      estimatedUsd: r.estimated_usd,
      warning: r.warning,
    })),
    spend: { todayItems: s.today_items, todayUsd: s.today_usd, monthItems: s.month_items, monthUsd: s.month_usd },
  };
}

/** The day in plain numbers, over the last 24 hours so it never reads zero just after UTC midnight. */
export type XSummary = {
  accounts: number;
  accountsAdded: number;
  readRuns: number;
  readPosts: number;
  topicsLive: number;
  topicsNew: number;
  topicsSearched: number;
  searchPosts: number;
  postsStored: number;
  people: number;
  claims: number;
  predictions: number;
  todayUsd: number;
  monthUsd: number;
  billUsd: number | null;
  warning: string | null;
  lastRunAt: string | null;
};

export async function xSummary(db: Db): Promise<XSummary> {
  const r = (
    await db.query(
      `with day as (select now() - interval '24 hours' as since,
                           date_trunc('day', now() at time zone 'utc') at time zone 'utc' as today,
                           date_trunc('month', now() at time zone 'utc') at time zone 'utc' as month)
       select
         (select count(*) from x_accounts where status = 'active')::int as accounts,
         (select count(*) from x_accounts, day where added_at >= day.since)::int as accounts_added,
         (select count(*) from x_runs, day where started_at >= day.since and pass is distinct from 'topic')::int as read_runs,
         (select coalesce(sum(items), 0) from x_runs, day where started_at >= day.since and pass is distinct from 'topic')::int as read_posts,
         (select count(*) from entities where type = 'topic' and coalesce(meta->>'status', 'live') <> 'retracted')::int as topics_live,
         (select count(*) from entities, day where type = 'topic' and created_at >= day.since)::int as topics_new,
         (select count(*) from x_runs, day where pass = 'topic' and started_at >= day.since and cardinality(handles) > 0)::int as topics_searched,
         (select coalesce(sum(items), 0) from x_runs, day where pass = 'topic' and started_at >= day.since)::int as search_posts,
         (select count(*) from items, day where x_handle is not null and ingested_at >= day.since)::int as posts_stored,
         (select count(distinct x_handle) from items, day where x_handle is not null and ingested_at >= day.since)::int as people,
         (select count(distinct c.id)
            from claims c
            join edges ed on ed.src_kind = 'claim' and ed.src_id = c.id::text and ed.rel = 'evidenced_by' and ed.dst_kind = 'span' and ed.retracted_at is null
            join spans s on s.id::text = ed.dst_id
            join episodes e on e.id = s.episode_id, day
           where c.status = 'live' and c.created_at >= day.since and e.source_id = 'x')::int as claims,
         (select count(*) from speaker_predictions where source_kind = 'x' and counts)::int as predictions,
         (select coalesce(sum(cost_usd), 0) from x_runs, day where started_at >= day.today)::float8 as today_usd,
         (select coalesce(sum(cost_usd), 0) from x_runs, day where started_at >= day.month)::float8 as month_usd,
         (select actual_usd::float8 from x_usage_checks order by checked_at desc limit 1) as bill_usd,
         (select warning from x_usage_checks order by checked_at desc limit 1) as warning,
         (select max(started_at) from x_runs) as last_run_at`,
    )
  ).rows[0];
  return {
    accounts: r.accounts, accountsAdded: r.accounts_added, readRuns: r.read_runs, readPosts: r.read_posts,
    topicsLive: r.topics_live, topicsNew: r.topics_new, topicsSearched: r.topics_searched, searchPosts: r.search_posts,
    postsStored: r.posts_stored, people: r.people, claims: r.claims, predictions: r.predictions,
    todayUsd: r.today_usd, monthUsd: r.month_usd, billUsd: r.bill_usd, warning: r.warning?.trim() || null,
    lastRunAt: r.last_run_at ? new Date(r.last_run_at).toISOString() : null,
  };
}

export type HotPost = { id: string; url: string; handle: string; name: string | null; body: string; likes: number | null; at: string };
export type HotTopic = XTopicRow & { top: HotPost[] };

/** Topics people posted about this week, busiest first, each with its most-liked posts. */
export async function hotTopics(db: Db, limit = 12, perTopic = 3): Promise<HotTopic[]> {
  const topics = (await listTopics(db)).filter((t) => t.posts7d > 0 && t.status !== "retracted").slice(0, limit);
  if (topics.length === 0) return [];
  const { rows } = await db.query(
    `select t.id as topic_id, p.*
       from unnest($1::text[]) as t(id)
       cross join lateral (
         select i.id, i.url, i.x_handle as handle, coalesce(a.name, xa.name) as name, i.body, i.likes,
                coalesce(i.published_at, i.ingested_at) as at
           from item_mentions m join items i on i.id = m.item_id
           left join x_accounts a on a.handle = i.x_handle
           left join x_authors xa on xa.handle = i.x_handle
          where m.entity_id = t.id and i.x_handle is not null
            and coalesce(i.published_at, i.ingested_at) >= now() - interval '7 days'
          order by i.likes desc nulls last, at desc
          limit $2
       ) p`,
    [topics.map((t) => t.id), perTopic],
  );
  const by = new Map<string, HotPost[]>();
  for (const r of rows) {
    const list = by.get(r.topic_id) ?? [];
    list.push({ id: r.id, url: r.url, handle: r.handle, name: r.name, body: r.body, likes: r.likes, at: new Date(r.at).toISOString() });
    by.set(r.topic_id, list);
  }
  return topics.map((t) => ({ ...t, top: by.get(t.id) ?? [] }));
}
