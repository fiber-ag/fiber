import type pg from "pg";
import type { Brief } from "../../src/brief-types.ts";
import { claimsByIds, type ClaimView } from "./claims.ts";
import { pool } from "./db.ts";
import { storySeries, type MoveSeries } from "./move-series.ts";

export type StoryMove = {
  target: string;
  label: string | null;
  pct_move: number;
  benchmark: string;
  benchmark_pct: number;
  entity: { id: string; name: string; image: string | null } | null;
};

/** A move on the story page, with its price path over the story's window. */
export type StoryMoveChart = StoryMove & { series: MoveSeries | null };

/** Something a story is about, as a tag that opens its topic page. */
export type EntityRef = { id: string; name: string; type: string; image: string | null };
/** A person who voiced one of the story's live claims. */
export type StoryVoice = { id: string; name: string; image: string | null };
/** Why a story is in the reader's Following list: they follow it, and/or it is about topics they track. */
export type FollowReason = { followed: boolean; about: EntityRef[] };

export type StoryRowView = {
  id: string;
  title: string;
  heat: number;
  heat_prev: number;
  /** The heat inputs a reader can follow: distinct sources and claims in the last 24h, and in the 24h before. */
  today: { sources: number; claims: number };
  yesterday: { sources: number; claims: number };
  /** Live claims per 24h window over the last 7 days, oldest first; the last entry is the last 24h. */
  daily: number[];
  day: number;
  claims: number;
  sources: number;
  headline: string | null;
  question?: string | null;
  latestAt?: string;
  asOf?: number;
  moves: StoryMove[];
  /** What its live claims are about (people aside), most claims first. */
  tags: EntityRef[];
  /** The people who voiced its live claims, most claims first, and how many there are. */
  voices: StoryVoice[];
  people: number;
  /** Set only in the Following list. */
  reason: FollowReason | null;
};

const LIMIT = 15;
const ID = /^\d{1,18}$/;

/**
 * Per story, over its live claims: totals, and the heat inputs for the last 24h and the 24h before it. A claim with no
 * evidence still counts as a claim; it just adds no source. A source is an outlet, as `sourceName` names it: the
 * CoinGecko news feed carries many, told apart by host. A span relaying an earlier report adds no source.
 */
const ROWS = `
  with member as (
    select e.dst_id::bigint as story_id, c.id as claim_id, c.first_said_at
    from edges e join claims c on c.id::text = e.src_id
    where e.rel = 'in_story' and e.src_kind = 'claim' and e.dst_kind = 'story' and e.retracted_at is null and c.status = 'live'
  ), pair as (
    select m.story_id, m.claim_id, m.first_said_at,
      case when ep.source_id = 'coingecko-news' then substring(ep.url from '://(?:www\\.)?([^/:]+)') else ep.source_id end as source_id
    from member m
    left join edges ev on ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.src_id = m.claim_id::text and ev.retracted_at is null
    left join spans sp on sp.id = ev.dst_id::bigint
      and not exists (select 1 from edges r where r.rel = 're_report_of' and r.src_kind = 'span' and r.src_id = sp.id::text and r.retracted_at is null)
    left join episodes ep on ep.id = sp.episode_id
  ), agg as (
    select story_id,
      count(distinct claim_id) as claims,
      count(distinct source_id) as sources,
      count(distinct source_id) filter (where first_said_at > now() - interval '24 hours') as sources_now,
      count(distinct claim_id) filter (where first_said_at > now() - interval '24 hours') as claims_now,
      count(distinct source_id) filter (where first_said_at <= now() - interval '24 hours' and first_said_at > now() - interval '48 hours') as sources_prev,
      count(distinct claim_id) filter (where first_said_at <= now() - interval '24 hours' and first_said_at > now() - interval '48 hours') as claims_prev,
      max(first_said_at) as last_at
    from pair group by story_id
  )
  select s.id::text as id, s.title, extract(epoch from now() - s.opened_at) as age_s,
    a.claims::int, a.sources::int,
    (a.sources_now * ln(1 + a.claims_now))::float8 as heat,
    (a.sources_prev * ln(1 + a.claims_prev))::float8 as heat_prev,
    a.sources_now::int, a.claims_now::int, a.sources_prev::int, a.claims_prev::int,
    a.last_at, to_char(a.last_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_iso,
    brief.body->>'headline' as headline, brief.body->>'question' as question,
    floor(extract(epoch from now()) * 1000)::float8 as as_of
  from stories s join agg a on a.story_id = s.id
  left join lateral (select body from story_briefs b where b.story_id = s.id order by b.version desc limit 1) brief on true`;

async function movesFor(db: pg.Pool, ids: string[]): Promise<Map<string, StoryMove[]>> {
  const out = new Map<string, StoryMove[]>();
  if (!ids.length) return out;
  const { rows } = await db.query(
    `select m.story_id::text as story_id, m.target, m.label, m.pct_move, m.benchmark, m.benchmark_pct,
       e.id as entity_id, e.name as entity_name, ei.image_url as entity_image
     from story_moves m
     left join entities e on e.id = 'cg:' || split_part(m.target, ':', 2)
     left join entity_images ei on ei.entity_id = e.id
     where m.story_id = any($1::bigint[]) order by abs(m.pct_move) desc, m.target`, [ids]);
  for (const r of rows) {
    const list = out.get(r.story_id) ?? [];
    list.push({
      target: r.target, label: r.label, pct_move: r.pct_move, benchmark: r.benchmark, benchmark_pct: r.benchmark_pct,
      entity: r.entity_id ? { id: r.entity_id, name: r.entity_name, image: r.entity_image ?? null } : null,
    });
    out.set(r.story_id, list);
  }
  return out;
}

const DAYS = 7;

async function dailyFor(db: pg.Pool, ids: string[], asOf: number): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>(ids.map((id) => [id, Array(DAYS).fill(0)]));
  if (!ids.length) return out;
  const { rows } = await db.query(
    `select e.dst_id as story_id, floor(extract(epoch from to_timestamp($3 / 1000.0) - c.first_said_at) / 86400)::int as ago, count(distinct c.id)::int as n
     from edges e join claims c on c.id::text = e.src_id and c.status = 'live'
     where e.rel = 'in_story' and e.src_kind = 'claim' and e.dst_kind = 'story' and e.retracted_at is null
       and e.dst_id = any($1::text[]) and c.first_said_at > to_timestamp($3 / 1000.0) - ($2 * interval '24 hours') and c.first_said_at <= to_timestamp($3 / 1000.0)
     group by 1, 2`, [ids, DAYS, asOf]);
  for (const r of rows) if (r.ago >= 0 && r.ago < DAYS) out.get(r.story_id)![DAYS - 1 - r.ago] = r.n;
  return out;
}

export type Momentum = "new" | "heating" | "steady" | "cooling" | "quiet";

/**
 * The story's momentum in one word: heat against the 24h before, with a 20% band either way counted as steady. Heating
 * also needs 2+ sources today, so one lone report after a quiet day reads steady, not hot.
 */
export function activityOf(s: Pick<StoryRowView, "heat" | "heat_prev" | "today" | "day">): Momentum {
  if (!s.today.claims) return "quiet";
  if (s.day <= 1) return "new";
  if (s.heat > s.heat_prev * 1.2 && s.today.sources >= 2) return "heating";
  if (s.heat < s.heat_prev * 0.8) return "cooling";
  return "steady";
}

/** Per story, from its live member claims: the non-person entities they are about and the people who voiced them, most claims first. */
async function aroundFor(db: pg.Pool, ids: string[]) {
  const tags = new Map<string, EntityRef[]>();
  const voices = new Map<string, StoryVoice[]>();
  if (!ids.length) return { tags, voices };
  const member = `from edges i join claims c on c.id::text = i.src_id and c.status = 'live'`;
  const inStory = `i.rel = 'in_story' and i.src_kind = 'claim' and i.dst_kind = 'story' and i.retracted_at is null and i.dst_id = any($1::text[])`;
  const [about, voiced] = await Promise.all([
    db.query(
      `select i.dst_id as story_id, en.id, en.name, en.type, ei.image_url as image, count(distinct c.id) as n
       ${member}
       join edges a on a.rel = 'about' and a.src_kind = 'claim' and a.src_id = i.src_id and a.dst_kind = 'entity' and a.retracted_at is null
       join entities en on en.id = a.dst_id and en.type <> 'person'
       left join entity_images ei on ei.entity_id = en.id
       where ${inStory} group by 1, 2, 3, 4, 5 order by n desc, en.name`, [ids]),
    db.query(
      `select i.dst_id as story_id, en.id, en.name, ei.image_url as image, count(distinct c.id) as n, max(c.first_said_at) as at
       ${member}
       join edges v on v.rel = 'voices' and v.src_kind = 'entity' and v.dst_kind = 'claim' and v.dst_id = i.src_id and v.retracted_at is null
       join entities en on en.id = v.src_id and en.type = 'person'
       left join entity_images ei on ei.entity_id = en.id
       where ${inStory} group by 1, 2, 3, 4 order by n desc, at desc, en.id`, [ids]),
  ]);
  for (const r of about.rows) push(tags, r.story_id, { id: r.id, name: r.name, type: r.type, image: r.image ?? null });
  for (const r of voiced.rows) push(voices, r.story_id, { id: r.id, name: r.name, image: r.image ?? null });
  return { tags, voices };
}

function push<V>(m: Map<string, V[]>, k: string, v: V) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

const TAGS = 4;
const VOICES = 4;

/** The reader's follows a Following list matches: story ids (survivors) and canonical topic ids. */
type Follows = { stories: Set<string>; topics: Set<string> };

async function shape(db: pg.Pool, rows: Record<string, any>[], follows: Follows | null = null): Promise<StoryRowView[]> {
  const ids = rows.map((r) => r.id);
  const [moves, daily, around] = await Promise.all([movesFor(db, ids), dailyFor(db, ids, rows[0]?.as_of), aroundFor(db, ids)]);
  return rows.map((r) => {
    const tags = around.tags.get(r.id) ?? [];
    const voices = around.voices.get(r.id) ?? [];
    return {
      id: r.id,
      title: r.title,
      heat: r.heat,
      heat_prev: r.heat_prev,
      today: { sources: r.sources_now, claims: r.claims_now },
      yesterday: { sources: r.sources_prev, claims: r.claims_prev },
      daily: daily.get(r.id) ?? Array(DAYS).fill(0),
      day: Math.floor(Number(r.age_s) / 86400) + 1,
      claims: r.claims,
      sources: r.sources,
      headline: r.headline,
      question: r.question,
      latestAt: r.last_iso,
      asOf: r.as_of,
      moves: moves.get(r.id) ?? [],
      tags: tags.slice(0, TAGS),
      voices: voices.slice(0, VOICES),
      people: voices.length,
      reason: follows && { followed: follows.stories.has(r.id), about: tags.filter((t) => follows.topics.has(t.id)) },
    };
  });
}

const RANK: Record<Momentum, number> = { heating: 0, new: 1, steady: 2, cooling: 3, quiet: 4 };

/** The three story lists under Topics. */
export const STORY_LISTS = ["trending", "following", "all"] as const;
export type StoryList = (typeof STORY_LISTS)[number];

/** A list from a URL value; anything else is Trending. */
export const parseStoryList = (raw: string | null | undefined): StoryList =>
  STORY_LISTS.includes(raw as StoryList) ? (raw as StoryList) : "trending";

/** The Topics link for a list, and for the page after `cursor`; Trending is the bare /topics. */
export function storyListHref(list: StoryList, cursor: string | null = null): string {
  const p = new URLSearchParams();
  if (list !== "trending") p.set("list", list);
  if (cursor && list !== "trending") p.set("after", cursor);
  const q = p.toString();
  return q ? `/topics?${q}` : "/topics";
}

/**
 * Trending is the top 15 worth a reader's time. All and Following page through every story newest activity first, quiet
 * and closed ones included: All optionally matching `q` in the title or headline, Following the stories the reader
 * follows (`stories`, ids from their cookie, a merged one counting as its survivor) and those about topics they track
 * (`topics`), including stories filed after the topic was tracked.
 */
export type StoryQuery =
  | { list: "trending" }
  | { list: "all"; q?: string | null; cursor?: string | null; limit?: number }
  | { list: "following"; stories: string[]; topics: string[]; cursor?: string | null; limit?: number };

/** One page of a list; `next` is the cursor for the page after it, null on the last. */
export type StoryPage = { stories: StoryRowView[]; next: string | null };

const PAGE = 20;
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)\|(\d{1,18})$/;

/** "<last_at>|<id>" of the last story on a page; anything else starts from the top. */
function parseCursor(raw: string | null | undefined): [string, string] | null {
  const m = raw ? CURSOR.exec(raw) : null;
  return m && !Number.isNaN(Date.parse(m[1])) ? [m[1], m[2]] : null;
}

export async function listStories(q: StoryQuery = { list: "trending" }, db: pg.Pool = pool): Promise<StoryPage> {
  if (q.list === "trending") return { stories: await trending(db), next: null };
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? PAGE) || PAGE, 1), 100);
  const params: unknown[] = [limit + 1];
  const arg = (v: unknown) => `$${params.push(v)}`;
  let where = "s.status <> 'merged'";
  const outer: string[] = [];
  let follows: Follows | null = null;
  if (q.list === "all" && q.q?.trim()) {
    const p = arg(`%${q.q.trim().replace(/[\\%_]/g, "\\$&")}%`);
    outer.push(`(r.title ilike ${p} or r.headline ilike ${p} or r.question ilike ${p})`);
  }
  if (q.list === "following") {
    follows = {
      stories: new Set((await followedStories(q.stories, db)).map((s) => s.id)),
      topics: new Set(await canonicalEntities(q.topics, db)),
    };
    if (!follows.stories.size && !follows.topics.size) return { stories: [], next: null };
    // From the tracked topics' about edges to the stories their live claims are filed in, so the index on edge targets leads.
    where += ` and (s.id = any(${arg([...follows.stories])}::bigint[]) or s.id in (
      select i.dst_id::bigint from edges ab
      join claims c on c.id::text = ab.src_id and c.status = 'live'
      join edges i on i.src_kind = 'claim' and i.src_id = ab.src_id and i.rel = 'in_story' and i.dst_kind = 'story' and i.retracted_at is null
      where ab.dst_kind = 'entity' and ab.dst_id = any(${arg([...follows.topics])}::text[]) and ab.rel = 'about' and ab.src_kind = 'claim'
        and ab.retracted_at is null))`;
  }
  const cursor = parseCursor(q.cursor);
  if (cursor) outer.push(`(r.last_at, r.id::bigint) < (${arg(cursor[0])}::timestamptz, ${arg(cursor[1])}::bigint)`);
  const { rows } = await db.query(
    `select * from (${ROWS} where ${where}) r where ${outer.join(" and ") || "true"} order by r.last_at desc, r.id::bigint desc limit $1`, params);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { stories: await shape(db, page, follows), next: rows.length > limit && last ? `${last.last_iso}|${last.id}` : null };
}

/** Open stories that are worth a reader's time (3+ live claims from 2+ sources): heating first, then by heat. */
async function trending(db: pg.Pool): Promise<StoryRowView[]> {
  // ponytail: ranks every qualifying open story in memory; page in SQL if open stories reach the thousands.
  const { rows } = await db.query(
    `${ROWS} where s.status = 'open' and a.claims >= 3 and a.sources >= 2 order by heat desc, s.last_claim_at desc, s.id`);
  const day = (r: Record<string, any>) => Math.floor(Number(r.age_s) / 86400) + 1;
  const rank = (r: Record<string, any>) =>
    RANK[activityOf({ heat: r.heat, heat_prev: r.heat_prev, today: { sources: r.sources_now, claims: r.claims_now }, day: day(r) })];
  const top = rows.map((r, i) => ({ r, i, k: rank(r) })).sort((a, b) => a.k - b.k || a.i - b.i).slice(0, LIMIT).map((x) => x.r);
  return shape(db, top);
}

/** A story the reader follows: the story each followed id now is, with the cookie ids that land on it (a merged story's included). */
export type FollowedStory = { id: string; title: string; from: string[] };

/** The reader's followed story ids as stories, in the order followed; a merged id lands on its survivor, unknown ids drop out. */
export async function followedStories(ids: string[], db: pg.Pool = pool): Promise<FollowedStory[]> {
  const valid = ids.filter((id) => ID.test(id));
  if (!valid.length) return [];
  const { rows } = await db.query(
    `with recursive walk (start, id, status, merged_into, depth) as (
       select s.id, s.id, s.status, s.merged_into, 0 from stories s where s.id = any($1::bigint[])
       union all
       select w.start, s.id, s.status, s.merged_into, w.depth + 1 from walk w join stories s on s.id = w.merged_into
       where w.status = 'merged' and w.depth < 20
     )
     select w.start::text as start, w.id::text as id, s.title from walk w join stories s on s.id = w.id where w.status <> 'merged'`, [valid]);
  const at = new Map(rows.map((r) => [r.start as string, r as { id: string; title: string }]));
  const out = new Map<string, FollowedStory>();
  for (const id of valid) {
    const s = at.get(id);
    if (!s) continue;
    const seen = out.get(s.id);
    if (seen) seen.from.push(id);
    else out.set(s.id, { id: s.id, title: s.title, from: [id] });
  }
  return [...out.values()];
}

/** Entity ids as the entities they now are: an alias reads as what it was merged into, whose about edges it gave up. */
async function canonicalEntities(ids: string[], db: pg.Pool): Promise<string[]> {
  if (!ids.length) return [];
  const { rows } = await db.query(
    `select coalesce(ec.canonical, t) as id from unnest($1::text[]) t left join entity_canonical ec on ec.id = t`, [ids]);
  return rows.map((r) => r.id);
}

/** Drops a brief item whose cited claims are all no longer live; an item citing nothing stays. */
function visibleBrief(brief: Brief, live: Set<string>): Brief {
  const keep = (item: { claims: string[] }) => !item.claims.length || item.claims.some((id) => live.has(id));
  return {
    headline: brief.headline,
    timeline: brief.timeline.filter(keep),
    views: brief.views.filter(keep),
    open_questions: brief.open_questions.filter(keep),
  };
}

/**
 * One story with its brief, claims and charted moves. A merged story resolves to its survivor, whose id the caller
 * redirects to. `cited` holds the live claims the brief cites that are not (or no longer) filed in the story.
 */
export async function getStory(id: string, db: pg.Pool = pool) {
  if (!ID.test(id)) return null;
  let current = id;
  const hops = new Set([id]);
  for (;;) {
    const { rows } = await db.query(`select status, merged_into::text as merged_into from stories where id = $1`, [current]);
    if (!rows.length) return null;
    if (rows[0].status !== "merged") break;
    current = rows[0].merged_into;
    if (hops.has(current)) return null;
    hops.add(current);
  }
  const { rows } = await db.query(`${ROWS} where s.id = $1`, [current]);
  const [story] = await shape(db, rows);
  if (!story) return null;
  const members = await db.query(
    `select src_id from edges where rel = 'in_story' and src_kind = 'claim' and dst_kind = 'story' and dst_id = $1 and retracted_at is null`, [current]);
  const [claims, latest, series] = await Promise.all([
    claimsByIds(members.rows.map((r) => r.src_id), db),
    db.query(`select body from story_briefs where story_id = $1 order by version desc limit 1`, [current]),
    storySeries(db, current),
  ]);
  let brief: Brief | null = latest.rows[0]?.body ?? null;
  let cited: ClaimView[] = [];
  const articles = new Map<string, string>();
  if (brief) {
    const filed = new Set(claims.map((c) => c.id));
    const ids = [...brief.timeline, ...brief.views, ...brief.open_questions].flatMap((i) => i.claims);
    cited = await claimsByIds([...new Set(ids)].filter((id) => !filed.has(id)), db);
    brief = visibleBrief(brief, new Set([...filed, ...cited.map((c) => c.id)]));
    const citedIds = new Set(ids);
    const urls = [...claims, ...cited].filter(c => citedIds.has(c.id)).flatMap(c =>
      c.evidence.filter(e => e.episode.kind === "article" && (!e.quote.trim() || e.episode.title?.includes(e.quote.trim()))).map(e => e.episode.url)
    );
    if (urls.length) {
      const result = await db.query(
        "select url, left(article_text, 1600) as excerpt from items where url = any($1::text[]) and article_text is not null",
        [[...new Set(urls)]],
      );
      for (const row of result.rows) articles.set(row.url, row.excerpt);
    }
  }
  const moves: StoryMoveChart[] = story.moves.map((m) => ({ ...m, series: series.get(m.target) ?? null }));
  return { story, brief, claims, cited, moves, articles };
}
