import "server-only";
import { pool } from "./db.ts";
import { bestPerKey, centroid, dot, median, project2d, type Vec } from "./analog-math.ts";

const DAY = 86_400_000;
/** "Now" is the last week of statements; a quiet topic falls back to its latest few. */
const NOW_DAYS = 7;
const NOW_MIN = 5;
const NOW_FALLBACK = 10;
/** Past moments the outcome figures are drawn from, and how many the table lists. */
export const MOMENTS = 20;
export const LISTED = 10;
/** Fewer recorded moves than this and a median says nothing; the page shows the count instead. */
export const MIN_SAMPLES = 8;
/** ponytail: every vector of the topic is compared in-process; move to pgvector when a topic passes ~20k statements. */
const MAX_POINTS = 2500;
export const WINDOWS = ["1h", "24h", "7d"] as const;
type Window = (typeof WINDOWS)[number];

export type Stance = "bullish" | "bearish" | "neutral" | null;
export type AnalogClaim = {
  id: string;
  statement: string;
  at: string;
  stance: Stance;
  speaker: { id: string; name: string; image: string | null } | null;
  /** Recorded % move of the topic's own price after the statement, by window. */
  moves: Partial<Record<Window, number>>;
};
export type Moment = AnalogClaim & { similarity: number; also: number };
/** A statement on the graph; x and y (0..1) seed the layout so similar statements start near each other. */
export type GraphNode = { id: string; x: number; y: number; stance: Stance; now: boolean; rank: number | null; text: string; who: string | null; at: string; match: number };
export type StatementGraph = { nodes: GraphNode[]; /** Index pairs: each statement to the ones closest to it in meaning. */ links: [number, number][]; center: { x: number; y: number }; of: number };
/** The graph draws the current statements and the past ones nearest to them; the rest would only be a grey cloud. */
const GRAPH_NOW = 150;
const GRAPH_PAST = 450;
const NEIGHBOURS = 2;
/** Below this two statements share a topic but not a point; a link would be noise. */
const LINK_MIN = 0.6;
export type Outcome = { window: Window; n: number; median: number | null; positive: number | null };
export type Analogs = {
  total: number;
  now: AnalogClaim[];
  /** Whether "now" really is the last week, or just the latest statements of a quiet topic. */
  recent: boolean;
  moments: Moment[];
  graph: StatementGraph;
  /** Stance of every current statement, not only the ones drawn. */
  stances: Record<"bullish" | "bearish" | "neutral", number>;
  said: number;
  outcomes: Outcome[];
  /** Share of the statements that had an embedding; below 1 the pipeline has a backlog. */
  embedded: number;
};

export type AnalogTopic = { id: string; name: string; image: string | null; recent: number };

/** Topics with a price history and the most statements this week: the ones with something to compare. */
export async function analogTopics(limit = 8): Promise<AnalogTopic[]> {
  const { rows } = await pool.query<AnalogTopic>(
    `select en.id, en.name, coalesce(i.image_url, en.meta->>'image') as image, count(distinct c.id)::int as recent
     from claims c
     join edges a on a.src_id = c.id::text and a.rel = 'about' and a.src_kind = 'claim' and a.dst_kind = 'entity' and a.retracted_at is null
     join entities en on en.id = a.dst_id and en.type <> 'person'
     left join entity_images i on i.entity_id = en.id
     where c.status = 'live' and c.first_said_at > now() - make_interval(days => $2)
       and exists (select 1 from claim_embeddings e where e.claim_id = c.id)
     group by en.id, i.image_url
     order by recent desc, en.name limit $1`,
    [limit, NOW_DAYS],
  );
  return rows;
}

type Row = { id: string; statement: string; at: Date; stance: Stance; vec: Buffer | null; speaker_id: string | null; speaker: string | null; image: string | null; moves: { w: Window; target: string; pct: number }[] | null };

/** What is being said about a topic now, the past days that sounded most like it, and what its price did after those. */
export async function analogs(topic: string): Promise<Analogs | null> {
  const { rows } = await pool.query<Row>(
    `select c.id::text, c.statement, c.first_said_at as at, case when c.stance_entity_id = $1 then c.stance end as stance, e.vec,
            p.id as speaker_id, p.name as speaker, pi.image_url as image,
            (select json_agg(json_build_object('w', m."window", 'target', m.target, 'pct', m.pct_move))
             from claim_moves m where m.claim_id = c.id and m."window" = any($3)) as moves
     from claims c
     join edges a on a.src_id = c.id::text and a.rel = 'about' and a.src_kind = 'claim' and a.dst_kind = 'entity'
       and a.dst_id = $1 and a.retracted_at is null
     left join claim_embeddings e on e.claim_id = c.id
     left join lateral (
       select en.id, en.name from edges v join entities en on en.id = v.src_id and en.type = 'person'
       where v.dst_id = c.id::text and v.rel = 'voices' and v.src_kind = 'entity' and v.dst_kind = 'claim' and v.retracted_at is null
       order by v.id limit 1) p on true
     left join entity_images pi on pi.entity_id = p.id
     where c.status = 'live'
     order by c.first_said_at desc, c.id desc limit $2`,
    [topic, MAX_POINTS, WINDOWS],
  );
  const embedded = rows.filter((r) => r.vec);
  if (embedded.length < NOW_MIN + 1) return null;

  // A topic's own price: the coin behind a "cg:" id, otherwise whichever target its statements are most often priced against.
  const own = topic.startsWith("cg:") ? `coin:${topic.slice(3)}` : null;
  const tally = new Map<string, number>();
  for (const r of rows) for (const m of r.moves ?? []) tally.set(m.target, (tally.get(m.target) ?? 0) + 1);
  const target = own && tally.has(own) ? own : [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];

  const items = embedded.map((r) => ({
    claim: {
      id: r.id, statement: r.statement, at: r.at.toISOString(), stance: r.stance,
      speaker: r.speaker_id && r.speaker ? { id: r.speaker_id, name: r.speaker, image: r.image } : null,
      moves: Object.fromEntries((r.moves ?? []).filter((m) => m.target === target).map((m) => [m.w, m.pct])),
    } satisfies AnalogClaim,
    // A copy: pg hands back a view into a shared buffer whose offset need not be aligned for Float32Array.
    vec: new Float32Array(new Uint8Array(r.vec!).buffer) as Vec,
    ms: r.at.getTime(),
  }));

  const week = items.filter((i) => i.ms > Date.now() - NOW_DAYS * DAY);
  const recent = week.length >= NOW_MIN;
  const now = recent ? week : items.slice(0, NOW_FALLBACK);
  const here = centroid(now.map((i) => i.vec));
  const cutoff = Math.min(...now.map((i) => i.ms));
  // Everything before "now": in a normal week that is 7+ days old, so its 7-day move has already happened.
  const past = items.filter((i) => i.ms < cutoff).map((i) => ({ ...i, similarity: dot(i.vec, here) }));
  const moments = bestPerKey(past, (i) => i.claim.at.slice(0, 10), (i) => i.similarity).slice(0, MOMENTS);

  // The day's best match may have no recorded move while a neighbour said that day does; a day has one price path.
  const dayMoves = new Map<string, AnalogClaim["moves"]>();
  for (const i of past) {
    const day = i.claim.at.slice(0, 10);
    dayMoves.set(day, { ...i.claim.moves, ...dayMoves.get(day) });
  }

  const rank = new Map(moments.map((m, k) => [m.claim.id, k + 1]));
  const nowIds = new Set(now.map((i) => i.claim.id));
  const drawn = [
    ...now.slice(0, GRAPH_NOW).map((i) => ({ ...i, similarity: dot(i.vec, here) })),
    ...[...past].sort((a, b) => (rank.has(b.claim.id) ? 2 : b.similarity) - (rank.has(a.claim.id) ? 2 : a.similarity)).slice(0, GRAPH_PAST),
  ];
  const xy = project2d([...drawn.map((i) => i.vec), here]);
  // ponytail: all pairs, ~180k dot products for 600 nodes; an index only if the graph grows past a few thousand.
  const links = new Map<string, [number, number]>();
  drawn.forEach((a, i) => {
    const near = drawn.map((b, j) => [j, j === i ? -1 : dot(a.vec, b.vec)] as const).sort((p, q) => q[1] - p[1]).slice(0, NEIGHBOURS);
    for (const [j, sim] of near) if (sim >= LINK_MIN) links.set(i < j ? `${i}-${j}` : `${j}-${i}`, i < j ? [i, j] : [j, i]);
  });
  const listed = moments.map((m) => ({ ...m.claim, moves: { ...dayMoves.get(m.claim.at.slice(0, 10)), ...m.claim.moves }, similarity: m.similarity, also: m.also }));

  return {
    total: rows.length,
    now: now.slice(0, 5).map((i) => i.claim),
    recent,
    moments: listed,
    graph: {
      nodes: drawn.map((i, k) => ({
        id: i.claim.id, x: xy[k][0], y: xy[k][1], stance: i.claim.stance, now: nowIds.has(i.claim.id), rank: rank.get(i.claim.id) ?? null,
        text: i.claim.statement.length > 180 ? `${i.claim.statement.slice(0, 179)}…` : i.claim.statement, who: i.claim.speaker?.name ?? null, at: i.claim.at, match: i.similarity,
      })),
      links: [...links.values()],
      center: { x: xy[drawn.length][0], y: xy[drawn.length][1] },
      of: items.length,
    },
    stances: { bullish: 0, bearish: 0, neutral: 0, ...Object.fromEntries(Object.entries(Object.groupBy(now.filter((i) => i.claim.stance), (i) => i.claim.stance!)).map(([k, v]) => [k, v!.length])) },
    said: now.length,
    outcomes: WINDOWS.map((window) => {
      const xs = listed.flatMap((m) => m.moves[window] ?? []);
      return { window, n: xs.length, median: median(xs), positive: xs.length ? xs.filter((x) => x > 0).length / xs.length : null };
    }),
    embedded: embedded.length / rows.length,
  };
}
