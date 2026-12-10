import type pg from "pg";
import type { Brief } from "../../src/brief-types.ts";
import { claimsByIds, type ClaimView } from "./claims.ts";
import { pool } from "./db.ts";

export type StoryMove = {
  target: string;
  label: string | null;
  pct_move: number;
  benchmark: string;
  benchmark_pct: number;
  entity: { id: string; name: string; image: string | null } | null;
};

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
  moves: StoryMove[];
};

const LIMIT = 15;
const ID = /^\d{1,18}$/;

/**
 * Per story, over its live claims: totals, and the heat inputs for the last 24h and the 24h before it. A claim with no
 * evidence still counts as a claim; it just adds no source.
 */
const ROWS = `
  with member as (
    select e.dst_id::bigint as story_id, c.id as claim_id, c.first_said_at
    from edges e join claims c on c.id::text = e.src_id
    where e.rel = 'in_story' and e.src_kind = 'claim' and e.dst_kind = 'story' and e.retracted_at is null and c.status = 'live'
  ), pair as (
    select m.story_id, m.claim_id, m.first_said_at, ep.source_id
    from member m
    left join edges ev on ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.src_id = m.claim_id::text and ev.retracted_at is null
    left join spans sp on sp.id::text = ev.dst_id
    left join episodes ep on ep.id = sp.episode_id
  ), agg as (
    select story_id,
      count(distinct claim_id) as claims,
      count(distinct source_id) as sources,
      count(distinct source_id) filter (where first_said_at > now() - interval '24 hours') as sources_now,
      count(distinct claim_id) filter (where first_said_at > now() - interval '24 hours') as claims_now,
      count(distinct source_id) filter (where first_said_at <= now() - interval '24 hours' and first_said_at > now() - interval '48 hours') as sources_prev,
      count(distinct claim_id) filter (where first_said_at <= now() - interval '24 hours' and first_said_at > now() - interval '48 hours') as claims_prev
    from pair group by story_id
  )
  select s.id::text as id, s.title, extract(epoch from now() - s.opened_at) as age_s,
    a.claims::int, a.sources::int,
    (a.sources_now * ln(1 + a.claims_now))::float8 as heat,
    (a.sources_prev * ln(1 + a.claims_prev))::float8 as heat_prev,
    a.sources_now::int, a.claims_now::int, a.sources_prev::int, a.claims_prev::int,
    (select b.body->>'headline' from story_briefs b where b.story_id = s.id order by b.version desc limit 1) as headline
  from stories s join agg a on a.story_id = s.id`;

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

async function dailyFor(db: pg.Pool, ids: string[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>(ids.map((id) => [id, Array(DAYS).fill(0)]));
  if (!ids.length) return out;
  const { rows } = await db.query(
    `select e.dst_id as story_id, floor(extract(epoch from now() - c.first_said_at) / 86400)::int as ago, count(*)::int as n
     from edges e join claims c on c.id::text = e.src_id and c.status = 'live'
     where e.rel = 'in_story' and e.src_kind = 'claim' and e.dst_kind = 'story' and e.retracted_at is null
       and e.dst_id = any($1::text[]) and c.first_said_at > now() - make_interval(days => $2)
     group by 1, 2`, [ids, DAYS]);
  for (const r of rows) if (r.ago >= 0 && r.ago < DAYS) out.get(r.story_id)![DAYS - 1 - r.ago] = r.n;
  return out;
}

export type Activity = "new" | "heating" | "steady" | "cooling" | "quiet";

/**
 * The story's momentum in one word: heat against the 24h before, with a 20% band either way counted as steady. Heating
 * also needs 2+ sources today, so one lone report after a quiet day reads steady, not hot.
 */
export function activityOf(s: Pick<StoryRowView, "heat" | "heat_prev" | "today" | "day">): Activity {
  if (!s.today.claims) return "quiet";
  if (s.day <= 1) return "new";
  if (s.heat > s.heat_prev * 1.2 && s.today.sources >= 2) return "heating";
  if (s.heat < s.heat_prev * 0.8) return "cooling";
  return "steady";
}

async function shape(db: pg.Pool, rows: Record<string, any>[]): Promise<StoryRowView[]> {
  const ids = rows.map((r) => r.id);
  const [moves, daily] = await Promise.all([movesFor(db, ids), dailyFor(db, ids)]);
  return rows.map((r) => ({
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
    moves: moves.get(r.id) ?? [],
  }));
}

const RANK: Record<Activity, number> = { heating: 0, new: 1, steady: 2, cooling: 3, quiet: 4 };

/** Open stories that are worth a reader's time (3+ live claims from 2+ sources): heating first, then by heat. */
export async function listStories(db: pg.Pool = pool): Promise<StoryRowView[]> {
  // ponytail: ranks every qualifying open story in memory; page in SQL if open stories reach the thousands.
  const { rows } = await db.query(
    `${ROWS} where s.status = 'open' and a.claims >= 3 and a.sources >= 2 order by heat desc, s.last_claim_at desc, s.id`);
  const day = (r: Record<string, any>) => Math.floor(Number(r.age_s) / 86400) + 1;
  const rank = (r: Record<string, any>) =>
    RANK[activityOf({ heat: r.heat, heat_prev: r.heat_prev, today: { sources: r.sources_now, claims: r.claims_now }, day: day(r) })];
  const top = rows.map((r, i) => ({ r, i, k: rank(r) })).sort((a, b) => a.k - b.k || a.i - b.i).slice(0, LIMIT).map((x) => x.r);
  return shape(db, top);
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

/** One story with its brief, claims and moves. A merged story resolves to its survivor, whose id the caller redirects to. */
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
  const claims = await claimsByIds(members.rows.map((r) => r.src_id), db);
  const latest = await db.query(`select body from story_briefs where story_id = $1 order by version desc limit 1`, [current]);
  let brief: Brief | null = latest.rows[0]?.body ?? null;
  if (brief) {
    const cited = [...brief.timeline, ...brief.views, ...brief.open_questions].flatMap((i) => i.claims).filter((c) => ID.test(c));
    const live = await db.query(`select id::text from claims where status = 'live' and id = any($1::bigint[])`, [cited]);
    brief = visibleBrief(brief, new Set(live.rows.map((r) => r.id)));
  }
  return { story, brief, claims, moves: story.moves };
}
