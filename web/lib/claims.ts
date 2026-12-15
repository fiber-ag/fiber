import { SPEAKER_HEADLINE } from "./speaker-headline.ts";
import type pg from "pg";
import { sourceName } from "./format.ts";
import { pool } from "./db.ts";
import { parseSourceGroup, type SourceGroup } from "./sources.ts";

export const SCHEMA_VERSION = 2;

/** What a claim is: a dated or conditional call, a view, or a reported fact; null for claims extracted before kinds. */
export type ClaimKind = "prediction" | "opinion" | "fact";

export type ClaimView = {
  id: string;
  statement: string;
  kind: ClaimKind | null;
  /** The lean, only ever on a tradable instrument (a coin or a US-listed stock) the claim is about. */
  stance: { value: "bullish" | "bearish" | "neutral"; entity_id: string } | null;
  certainty: string;
  condition: string | null;
  target: string | null;
  prediction: unknown;
  review?: "open" | "true" | "false" | "unresolved" | "overdue" | null;
  verdict_reason?: string | null;
  review_source?: "video" | "x" | "article" | null;
  target_time: string | null;
  first_said_at: string;
  status: "live" | "merged" | "retracted";
  merged_into: string | null;
  /** headline: who the person is ("Co-Founder & CEO, Jito Labs"), from their profile; what gives the statement its weight. */
  speakers: { entity_id: string | null; name: string; image: string | null; headline: string | null }[];
  voices: number;
  entities: { id: string; name: string; type: string; image: string | null; tradable: boolean }[];
  evidence: {
    span_id: string;
    quote: string;
    attribution: string;
    speaker_name?: string;
    speaker_id?: string;
    said_at: string;
    /** Seconds into the recording, for a talk or stream. */
    t0: number | null;
    /** A recorded talk carries its video's own title, not the stream session's. */
    episode: { id: string; kind: string; source_id: string; title: string; url: string };
    /** The span this one relays, when the resolve stage found it to be a re-report. */
    re_report_of: string | null;
  }[];
  /** Claims resolved into this one (their same_as edges point here). */
  merged_from: string[];
  /** Events the claim refers to, on the global clock. */
  events: { id: string; name: string; occurs_on: string; kind: string }[];
  /** Links are stored premise -> claim: these are the claims this one is a premise for. */
  supports: string[];
  attacks: string[];
  /** The live premises that support or attack this claim. */
  supported_by: string[];
  attacked_by: string[];
  moves: { target: string; entity_id: string | null; window: string; pct_move: number; benchmark: string; benchmark_pct: number; via: string | null }[];
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/** Date.parse rolls impossible dates over (Feb 30 becomes Mar 2), so the date part must survive a round trip. */
function validCursorTime(at: string) {
  const ms = Date.parse(at);
  return ISO_AT.test(at) && !at.startsWith("0000") && !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === at.slice(0, 10);
}
const ID = /^\d{1,18}$/;

type Row = Record<string, any>;

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

/** Shapes claim rows with their graph around them in one query per relation, counting only active edges. */
async function shape(db: pg.Pool, rows: Row[]): Promise<ClaimView[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => String(r.id));
  const predictionIds = rows.filter((r) => r.kind === "prediction").map((r) => String(r.id));
  const [voices, about, evidence, links, incoming, moves, mergedFrom, events, reviews] = await Promise.all([
    db.query(
      `select e.dst_id as claim_id, en.id, en.name, ei.image_url as image, ${SPEAKER_HEADLINE} as headline from edges e join entities en on en.id = e.src_id left join entity_images ei on ei.entity_id = en.id
       left join entity_profiles p on p.entity_id = en.id and p.source <> 'none'
       where e.rel = 'voices' and e.src_kind = 'entity' and e.dst_kind = 'claim' and e.dst_id = any($1) and e.retracted_at is null
       order by e.id`, [ids]),
    db.query(
      // Mirrors TRADABLE_SQL in src/registry.ts: a tokenized stock counts only with a Solana mint.
      `select e.src_id as claim_id, en.id, en.name, en.type, ei.image_url as image,
              ((en.type = 'asset' and not (coalesce(en.meta->>'coingecko_id', '') ~ '-(xstocks?|ondo-tokenized-stock|bstocks|bstocks-tokenized-stock)$' and en.meta#>>'{platforms,solana}' is null))
                or (en.type = 'org' and (nullif(en.meta->>'us_ticker', '') is not null or nullif(en.meta->>'coingecko_stock_id', '') is not null))) as tradable from edges e join entities en on en.id = e.dst_id left join entity_images ei on ei.entity_id = en.id
       where e.rel = 'about' and e.src_kind = 'claim' and e.dst_kind = 'entity' and e.src_id = any($1) and e.retracted_at is null
       order by e.id`, [ids]),
    db.query(
      `select e.src_id as claim_id, e.meta, s.id as span_id, to_char(s.said_at at time zone 'UTC', ${ISO}) as said_at, s.t0,
              ep.id as episode_id, ep.kind, ep.source_id, coalesce(v.title, ep.title) as title,
              coalesce(xi.url, ep.url) as url,
              (select r.dst_id from edges r where r.rel = 're_report_of' and r.src_kind = 'span' and r.src_id = e.dst_id
                 and r.retracted_at is null order by r.id limit 1) as re_report_of
       from edges e join spans s on s.id::text = e.dst_id join episodes ep on ep.id = s.episode_id
       left join items xi on xi.id = s.item_id
       left join videos v on v.session_id::text = ep.stream_session_id
       where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.dst_kind = 'span' and e.src_id = any($1) and e.retracted_at is null
       order by s.said_at, s.id`, [ids]),
    db.query(
      `select src_id as claim_id, rel, dst_id from edges
       where rel in ('supports', 'attacks') and src_kind = 'claim' and dst_kind = 'claim' and src_id = any($1) and retracted_at is null
       order by id`, [ids]),
    db.query(
      `select e.dst_id as claim_id, e.rel, e.src_id as dst_id from edges e join claims p on p.id::text = e.src_id
       where e.rel in ('supports', 'attacks') and e.src_kind = 'claim' and e.dst_kind = 'claim' and e.dst_id = any($1)
         and e.retracted_at is null and p.status = 'live'
       order by e.id`, [ids]),
    db.query(
      `select m.claim_id::text as claim_id, m.target, m."window", m.pct_move, m.benchmark, m.benchmark_pct, m.via,
              (select en.id from entities en where m.target like 'coin:%' and en.meta->>'coingecko_id' = substr(m.target, 6)
               order by en.id limit 1) as entity_id
       from claim_moves m
       where m.claim_id::text = any($1)
       order by array_position(array['15m', '1h', '24h', '7d'], m."window"), m.target`, [ids]),
    db.query(
      `select dst_id as claim_id, src_id from edges
       where rel = 'same_as' and src_kind = 'claim' and dst_kind = 'claim' and dst_id = any($1) and retracted_at is null
       order by src_id::bigint`, [ids]),
    db.query(
      `select e.src_id as claim_id, ev.id::text as id, ev.name, ev.occurs_on::text as occurs_on, ev.kind
       from edges e join events ev on ev.id::text = e.dst_id
       where e.rel = 'refers_to' and e.src_kind = 'claim' and e.dst_kind = 'event' and e.src_id = any($1) and e.retracted_at is null
       order by ev.occurs_on, ev.id`, [ids]),
    predictionIds.length ? db.query(
      `select claim_id::text, source_kind, verdict_reason,
              coalesce(verdict, case when target_time < (now() at time zone 'utc')::date then 'overdue' else 'open' end) as review
       from speaker_predictions where claim_id = any($1::bigint[])`, [predictionIds]) : null,
  ]);

  const by = (res: pg.QueryResult) => {
    const m = new Map<string, Row[]>();
    for (const r of res.rows) push(m, r.claim_id, r);
    return m;
  };
  const voiceBy = by(voices), aboutBy = by(about), evidenceBy = by(evidence), linkBy = by(links), incomingBy = by(incoming), moveBy = by(moves);
  const mergedBy = by(mergedFrom), eventBy = by(events);

  const reviewBy = new Map(reviews?.rows.map((r) => [r.claim_id, r]));
  return rows.map((r) => {
    const id = String(r.id);
    const review = reviewBy.get(id);
    const ev = (evidenceBy.get(id) ?? []).map((e) => ({
      span_id: String(e.span_id),
      quote: String(e.meta?.quote ?? ""),
      attribution: String(e.meta?.attribution ?? ""),
      said_at: e.said_at as string,
      t0: e.t0 ?? null,
      episode: { id: String(e.episode_id), kind: e.kind, source_id: e.source_id, title: e.title, url: e.url },
      re_report_of: (e.re_report_of as string | null) ?? null,
      speaker_name: e.meta?.speaker_name as string | undefined,
      speaker_id: e.meta?.speaker_id as string | undefined,
    }));
    const speakers: ClaimView["speakers"] = [];
    const seen = new Set<string>();
    for (const v of voiceBy.get(id) ?? []) {
      if (!seen.has(v.id)) { seen.add(v.id); speakers.push({ entity_id: v.id, name: v.name, image: v.image ?? null, headline: v.headline ?? null }); }
    }
    if (!speakers.length) {
      for (const e of ev) {
        const name = e.speaker_name?.trim();
        if (name && !seen.has(name)) { seen.add(name); speakers.push({ entity_id: null, name, image: null, headline: null }); }
      }
    }
    const entities = (aboutBy.get(id) ?? []).map((a) => ({ id: a.id, name: a.name, type: a.type, image: a.image ?? null, tradable: a.tradable }));
    // A stance whose instrument lost its about edge has nothing left to lean on.
    const stanceOn = r.stance && entities.find((e) => e.id === r.stance_entity_id && e.tradable);
    const rel = (from: Map<string, Row[]>, kind: string) => (from.get(id) ?? []).filter((l) => l.rel === kind).map((l) => String(l.dst_id));
    return {
      id,
      statement: r.statement,
      kind: r.kind ?? null,
      stance: stanceOn ? { value: r.stance, entity_id: r.stance_entity_id } : null,
      certainty: r.certainty,
      condition: r.condition,
      target: r.target,
      prediction: r.prediction,
      target_time: r.target_time,
      first_said_at: r.first_said_at,
      status: r.status,
      merged_into: null,
      speakers,
      voices: speakers.length,
      entities,
      evidence: ev,
      ...(review && { review: review.review, review_source: review.source_kind, verdict_reason: review.verdict_reason }),
      supports: rel(linkBy, "supports"),
      attacks: rel(linkBy, "attacks"),
      supported_by: rel(incomingBy, "supports"),
      attacked_by: rel(incomingBy, "attacks"),
      merged_from: (mergedBy.get(id) ?? []).map((m) => String(m.src_id)),
      events: (eventBy.get(id) ?? []).map((ev) => ({ id: ev.id, name: ev.name, occurs_on: ev.occurs_on, kind: ev.kind })),
      moves: (moveBy.get(id) ?? []).map((m) => ({
        target: m.target, entity_id: m.entity_id ?? null, window: m.window, pct_move: m.pct_move, benchmark: m.benchmark, benchmark_pct: m.benchmark_pct, via: m.via,
      })),
    };
  });
}

/** A claim's kind; one filed before kinds counts as a prediction when it carries one. */
const KIND_COL = "coalesce(c.kind, case when c.prediction is not null then 'prediction' end)";

const CLAIM_COLS = `c.id, c.statement, ${KIND_COL} as kind, c.stance, c.stance_entity_id, c.certainty, c."condition", c.target, c.prediction, c.target_time::text as target_time,
  to_char(c.first_said_at at time zone 'UTC', ${ISO}) as first_said_at, c.status`;

/** The SQL test for a claim having evidence in a source group, mirroring `sourceGroup` in sources.ts. */
const GROUP_SQL: Record<SourceGroup, string> = {
  x: "s.kind = 'x'",
  live: "s.kind = 'stream'",
  treasury: "s.kind = 'treasury'",
  videos: "s.kind = 'video'",
  macro: "s.kind = 'rss' and s.about is not null",
  crypto: "s.kind not in ('x', 'stream', 'treasury', 'video') and not (s.kind = 'rss' and s.about is not null)",
};

/** A feed tab: claims of one kind, or claims said in a recorded talk or stream. */
export type FeedKind = "opinion" | "prediction" | "talk";
export const FEED_KINDS: FeedKind[] = ["opinion", "prediction", "talk"];
/** Newest first, or the claims the most reports carried first. */
export type FeedSort = "newest" | "reported";

const KIND_SQL: Record<FeedKind, string> = {
  opinion: "c.kind = 'opinion'",
  prediction: `${KIND_COL} = 'prediction'`,
  talk: `exists (select 1 from edges ev join spans sp on sp.id = ev.dst_id::bigint join episodes ep on ep.id = sp.episode_id
    where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.src_id = c.id::text and ev.retracted_at is null and ep.kind = 'stream')`,
};

// News from the CoinGecko feed has a different publisher on each article.
const OUTLET_SQL = `case when ep.source_id = 'coingecko-news'
  then coalesce(substring(lower(ep.url) from '^https?://(?:(?:www|en)[.])?([^/:?#]+)'), ep.source_id)
  else ep.source_id end`;

export async function feedOutlets(db: pg.Pool = pool) {
  const { rows } = await db.query<{ id: string; source: string; url: string }>(
    `select ${OUTLET_SQL} as id, ep.source_id as source, min(ep.url) as url
     from episodes ep where exists (select 1 from spans s join edges ev on ev.dst_id = s.id::text
       join claims c on c.id::text = ev.src_id and c.status = 'live'
       where s.episode_id = ep.id and ev.rel = 'evidenced_by' and ev.src_kind = 'claim'
         and ev.dst_kind = 'span' and ev.retracted_at is null)
     group by 1, 2`);
  return rows.map((r) => ({ id: r.id, label: sourceName(r.source, r.url) })).sort((a,b) => a.label.localeCompare(b.label));
}

const REPORTS_SQL = `(select count(distinct case when ep.source_id = 'x' then coalesce('x:' || sp.person_id, 'x:' || sp.id::text) else ${OUTLET_SQL} end) from edges ev join spans sp on sp.id = ev.dst_id::bigint join episodes ep on ep.id = sp.episode_id
  where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.src_id = c.id::text and ev.retracted_at is null)::int`;

export type ClaimQuery = {
  cursor?: string | null;
  limit?: number;
  source?: SourceGroup | null;
  outlet?: string;
  format?: "article" | "stream" | "x";
  excludeSpeaker?: string;
  story?: string | null;
  q?: string | null;
  /** Only claims one of these entities voices. */
  speakers?: string[];
  /** Only claims about this entity. */
  entity?: string | null;
  entities?: string[];
  kind?: FeedKind | null;
  /** Only claims that lean this way on an instrument. */
  stance?: "bullish" | "bearish" | null;
  /** Only claims first said within this many days. */
  days?: number | null;
  recordings?: boolean;
  latestByPerson?: boolean;
  sort?: FeedSort;
  db?: pg.Pool;
};

/**
 * Live claims, every filter applied before the page is cut. Newest first, the cursor is "<iso>|<id>" of the last claim;
 * most reported first, it is "<reports>|<iso>|<id>".
 */
export async function listClaims(q: ClaimQuery = {}) {
  const db = q.db ?? pool;
  const sort = q.sort ?? "newest";
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const params: unknown[] = [limit + 1];
  const arg = (v: unknown) => `$${params.push(v)}`;
  let where = "";
  let after = "";
  if (q.cursor) {
    const parts = q.cursor.split("|");
    const [n, at, id] = sort === "reported" ? parts : ["", ...parts];
    if (parts.length === (sort === "reported" ? 3 : 2) && (sort !== "reported" || /^\d{1,9}$/.test(n)) && validCursorTime(at) && ID.test(id)) {
      after = sort === "reported"
        ? `and (c.reports, c.at, c.id) < (${arg(Number(n))}::int, ${arg(at)}::timestamptz, ${arg(id)}::bigint)`
        : `and (c.at, c.id) < (${arg(at)}::timestamptz, ${arg(id)}::bigint)`;
    }
  }
  if (q.story) {
    where += ` and exists (select 1 from edges i where i.rel = 'in_story' and i.src_kind = 'claim' and i.src_id = c.id::text
      and i.dst_kind = 'story' and i.dst_id = ${arg(q.story)} and i.retracted_at is null)`;
  }
  if (q.excludeSpeaker) {
    where += ` and not exists (select 1 from edges v where v.rel = 'voices' and v.src_kind = 'entity' and v.src_id = ${arg(q.excludeSpeaker)}
      and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null)`;
  }
  if (q.source || q.outlet || q.format || q.recordings) {
    where += ` and exists (select 1 from edges ev join spans sp on sp.id = ev.dst_id::bigint join episodes ep on ep.id = sp.episode_id
      join sources s on s.id = ep.source_id
      where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.src_id = c.id::text and ev.retracted_at is null ${q.source ? 'and ' + GROUP_SQL[q.source] : ''}
        ${q.recordings ? "and (ep.kind = 'stream' or ep.source_id like '%-yt')" : ''}
        ${q.format ? 'and ep.kind = ' + arg(q.format) : ''}
        ${q.outlet ? 'and ' + OUTLET_SQL + ' = ' + arg(q.outlet) : ''})`;
  }
  if (q.speakers?.length) {
    where += ` and exists (select 1 from edges v where v.rel = 'voices' and v.src_kind = 'entity' and v.src_id = any(${arg(q.speakers)}::text[])
      and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null)`;
  }
  if (q.entity || q.entities) {
    where += ` and exists (select 1 from edges a where a.rel = 'about' and a.src_kind = 'claim' and a.src_id = c.id::text
      and a.dst_kind = 'entity' and a.dst_id = any(${arg(q.entity ? [q.entity] : q.entities)}::text[]) and a.retracted_at is null)`;
  }
  if (q.kind) where += ` and ${KIND_SQL[q.kind]}`;
  if (q.stance) where += ` and c.stance = ${arg(q.stance)} and c.stance_entity_id is not null`;
  if (q.days && q.days > 0) where += ` and c.first_said_at >= now() - make_interval(days => ${arg(Math.trunc(q.days))}::int)`;
  const text = q.q?.trim();
  if (text) {
    const p = arg(`%${text.replace(/[\\%_]/g, "\\$&")}%`);
    where += ` and (c.statement ilike ${p} or exists (select 1 from edges a join entities en on en.id = a.dst_id
      where a.rel in ('about', 'voices') and a.src_id = c.id::text and a.src_kind = 'claim' and a.retracted_at is null and en.name ilike ${p})
      or exists (select 1 from edges ev where ev.src_kind = 'claim' and ev.src_id = c.id::text
        and ev.rel = 'evidenced_by' and ev.dst_kind = 'span' and ev.retracted_at is null and ev.meta->>'quote' ilike ${p})
      or exists (select 1 from edges v join entities en on en.id = v.src_id
      where v.rel = 'voices' and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null and en.name ilike ${p}))`;
  }
  if (q.latestByPerson) {
    where = ` and c.id in (
      select distinct on (v.src_id) c.id
      from claims c join edges v on v.dst_id = c.id::text and v.dst_kind = 'claim'
        and v.rel = 'voices' and v.src_kind = 'entity' and v.retracted_at is null
      join entities person on person.id = v.src_id and person.type = 'person'
      where c.status = 'live' ${where}
        and not exists (select 1 from edges other where other.rel = 'voices' and other.src_kind = 'entity' and other.dst_kind = 'claim'
          and other.dst_id = c.id::text and other.src_id <> v.src_id and other.retracted_at is null)
      order by v.src_id, c.first_said_at desc, c.id desc)`;
  }
  const order = sort === "reported" ? "c.reports desc, c.at desc, c.id desc" : "c.at desc, c.id desc";
  const { rows } = await db.query(
    `select * from (select ${CLAIM_COLS}, c.first_said_at as at, ${sort === "reported" ? REPORTS_SQL : "0"} as reports
       from claims c where c.status = 'live' ${where}) c
     where true ${after} order by ${order} limit $1`, params);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const key = last && (sort === "reported" ? `${last.reports}|${last.first_said_at}|${last.id}` : `${last.first_said_at}|${last.id}`);
  return {
    schema_version: SCHEMA_VERSION as 2,
    claims: await shape(db, page),
    next_cursor: rows.length > limit && key ? key : null,
  };
}

/** The filters a feed URL carries. Pages and /api/claims read them alike, so later pages match the first. */
export function parseClaimQuery(p: URLSearchParams): ClaimQuery {
  const kind = p.get("kind"), days = Number(p.get("days")), limit = Number(p.get("limit"));
  return {
    cursor: p.get("cursor"),
    limit: limit > 0 ? limit : undefined,
    source: parseSourceGroup(p.get("source")),
    ...(p.get("outlet") && { outlet: p.get("outlet")!.slice(0, 253) }),
    ...(p.get("excludeSpeaker") && { excludeSpeaker: p.get("excludeSpeaker")!.slice(0, 120) }),
    ...(p.get("format") === "stream" || p.get("format") === "article" ? { format: p.get("format") as "stream" | "article" } : {}),
    q: p.get("q")?.trim().slice(0, 200) || null,
    speakers: p.getAll("speaker").filter(Boolean).slice(0, 200),
    entity: p.get("entity"),
    kind: FEED_KINDS.includes(kind as FeedKind) ? (kind as FeedKind) : null,
    days: Number.isInteger(days) && days > 0 && days <= 36500 ? days : null,
    sort: p.get("sort") === "reported" ? "reported" : "newest",
  };
}

/** The live claims among `ids`, newest first. */
export async function claimsByIds(ids: string[], db: pg.Pool = pool): Promise<ClaimView[]> {
  const valid = ids.filter((id) => ID.test(id));
  if (!valid.length) return [];
  const { rows } = await db.query(
    `select ${CLAIM_COLS} from claims c where c.status = 'live' and c.id = any($1::bigint[]) order by c.first_said_at desc, c.id desc`, [valid]);
  return shape(db, rows);
}

/** One claim; a merged claim resolves through its same_as edge to the live one, which carries merged_into. */
export async function getClaim(id: string, db: pg.Pool = pool) {
  if (!ID.test(id)) return null;
  let currentId = id;
  const hops = new Set([id]);
  for (;;) {
    const { rows } = await db.query(`select ${CLAIM_COLS} from claims c where c.id = $1`, [currentId]);
    if (!rows.length) return null;
    if (rows[0].status !== "merged") {
      const [claim] = await shape(db, rows);
      if (currentId !== id) claim.merged_into = currentId;
      return { schema_version: SCHEMA_VERSION as 2, claim };
    }
    const next = await db.query(
      `select dst_id from edges where rel = 'same_as' and src_kind = 'claim' and dst_kind = 'claim' and src_id = $1 and retracted_at is null
       order by id desc limit 1`, [currentId]);
    const to = next.rows[0]?.dst_id as string | undefined;
    if (!to || hops.has(to)) {
      const [claim] = await shape(db, rows);
      return { schema_version: SCHEMA_VERSION as 2, claim };
    }
    hops.add(to);
    currentId = to;
  }
}

export type ClaimContext = { topic: string | null; outlet: string | null };

/** First non-person subject and earliest available report, batched for directory rows. */
export async function claimContext(ids: string[], db: pg.Pool = pool) {
  const context = new Map<string, ClaimContext>();
  if (!ids.length) return context;
  const { rows } = await db.query(
    `with subjects as (
       select distinct on (e.src_id) e.src_id, en.name
       from edges e join entities en on en.id = e.dst_id
       where e.src_kind = 'claim' and e.src_id = any($1::text[]) and e.rel = 'about'
         and e.dst_kind = 'entity' and en.type <> 'person' and e.retracted_at is null
       order by e.src_id, e.id
     ), reports as (
       select distinct on (e.src_id) e.src_id, ep.source_id, ep.url
       from edges e join spans s on s.id::text = e.dst_id join episodes ep on ep.id = s.episode_id
       where e.src_kind = 'claim' and e.src_id = any($1::text[]) and e.rel = 'evidenced_by'
         and e.dst_kind = 'span' and e.retracted_at is null
       order by e.src_id, s.said_at, s.id
     )
     select src_id, name, source_id, url from subjects full join reports using (src_id)`, [ids]);
  for (const r of rows) context.set(r.src_id, { topic: r.name, outlet: r.source_id ? sourceName(r.source_id, r.url) : null });
  return context;
}

export type Voice = {
  id: string;
  name: string;
  type: string;
  said: number;
  about: number;
  lastAt: string;
  latest: string;
  latestId: string;
  image: string | null;
  headline: string | null;
  roles: { title: string; org: string | null }[];
  /** Where the profile came from (wikipedia, stream, manual, ...), null when none was found. */
  profileSource: string | null;
  profileUrl: string | null;
};

/** Entities of `types` with live claims they voice (said) or that name them (about), newest activity first; aliases fold into their target. */
export async function listVoices(types: string[], db: pg.Pool = pool): Promise<Voice[]> {
  const { rows } = await db.query(
    `with hits as (
       select e.src_id as entity_id, c.id, c.statement, c.first_said_at as at, true as said
       from edges e join claims c on c.id::text = e.dst_id and c.status = 'live'
       where e.rel = 'voices' and e.src_kind = 'entity' and e.dst_kind = 'claim' and e.retracted_at is null
       union all
       select e.dst_id, c.id, c.statement, c.first_said_at, false
       from edges e join claims c on c.id::text = e.src_id and c.status = 'live'
       where e.rel = 'about' and e.src_kind = 'claim' and e.dst_kind = 'entity' and e.retracted_at is null
     )
     select en.id, en.name, en.type,
       count(distinct h.id) filter (where h.said)::int as said,
       count(distinct h.id) filter (where not h.said)::int as about,
       to_char(max(h.at) at time zone 'UTC', ${ISO}) as last_at,
       (array_agg(h.id::text order by h.said desc, h.at desc, h.id desc))[1] as latest_id,
       (array_agg(h.statement order by h.said desc, h.at desc, h.id desc))[1] as latest,
       ei.image_url as image, ${SPEAKER_HEADLINE} as headline, coalesce(p.roles, '[]') as roles, p.source as profile_source, p.url as profile_url
     from hits h join entities en on en.id = h.entity_id
     left join entity_profiles p on p.entity_id = en.id and p.source <> 'none'
     left join entity_images ei on ei.entity_id = en.id
     where en.type = any($1::text[])
       and not exists (select 1 from edges al where al.rel = 'alias_of' and al.src_kind = 'entity' and al.src_id = en.id and al.retracted_at is null)
     group by en.id, p.entity_id, ei.image_url
     order by max(h.at) desc, en.name`,
    [types],
  );
  return rows.map((r) => ({
    id: r.id, name: r.name, type: r.type, said: r.said, about: r.about, lastAt: r.last_at, latest: r.latest, latestId: r.latest_id,
    image: r.image ?? null, headline: r.headline ?? null, roles: r.roles, profileSource: r.profile_source ?? null, profileUrl: r.profile_url ?? null,
  }));
}
