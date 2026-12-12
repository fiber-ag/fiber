import type pg from "pg";
import { pool } from "./db.ts";
import type { SourceGroup } from "./sources.ts";

export const SCHEMA_VERSION = 2;

export type ClaimView = {
  id: string;
  statement: string;
  /** The lean, only ever on a tradable instrument (a coin or a US-listed stock) the claim is about. */
  stance: { value: "bullish" | "bearish" | "neutral"; entity_id: string } | null;
  certainty: string;
  condition: string | null;
  target: string | null;
  prediction: unknown;
  target_time: string | null;
  first_said_at: string;
  status: "live" | "merged" | "retracted";
  merged_into: string | null;
  speakers: { entity_id: string | null; name: string; image: string | null }[];
  voices: number;
  entities: { id: string; name: string; type: string; image: string | null; tradable: boolean }[];
  evidence: {
    span_id: string;
    quote: string;
    attribution: string;
    said_at: string;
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
  const [voices, about, evidence, links, incoming, moves, mergedFrom, events] = await Promise.all([
    db.query(
      `select e.dst_id as claim_id, en.id, en.name, ei.image_url as image from edges e join entities en on en.id = e.src_id left join entity_images ei on ei.entity_id = en.id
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
      `select e.src_id as claim_id, e.meta, s.id as span_id, to_char(s.said_at at time zone 'UTC', ${ISO}) as said_at,
              ep.id as episode_id, ep.kind, ep.source_id, ep.title, ep.url,
              (select r.dst_id from edges r where r.rel = 're_report_of' and r.src_kind = 'span' and r.src_id = e.dst_id
                 and r.retracted_at is null order by r.id limit 1) as re_report_of
       from edges e join spans s on s.id::text = e.dst_id join episodes ep on ep.id = s.episode_id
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
  ]);

  const by = (res: pg.QueryResult) => {
    const m = new Map<string, Row[]>();
    for (const r of res.rows) push(m, r.claim_id, r);
    return m;
  };
  const voiceBy = by(voices), aboutBy = by(about), evidenceBy = by(evidence), linkBy = by(links), incomingBy = by(incoming), moveBy = by(moves);
  const mergedBy = by(mergedFrom), eventBy = by(events);

  return rows.map((r) => {
    const id = String(r.id);
    const ev = (evidenceBy.get(id) ?? []).map((e) => ({
      span_id: String(e.span_id),
      quote: String(e.meta?.quote ?? ""),
      attribution: String(e.meta?.attribution ?? ""),
      said_at: e.said_at as string,
      episode: { id: String(e.episode_id), kind: e.kind, source_id: e.source_id, title: e.title, url: e.url },
      re_report_of: (e.re_report_of as string | null) ?? null,
      speaker_name: e.meta?.speaker_name as string | undefined,
    }));
    const speakers: ClaimView["speakers"] = [];
    const seen = new Set<string>();
    for (const v of voiceBy.get(id) ?? []) {
      if (!seen.has(v.id)) { seen.add(v.id); speakers.push({ entity_id: v.id, name: v.name, image: v.image ?? null }); }
    }
    if (!speakers.length) {
      for (const e of ev) {
        const name = e.speaker_name?.trim();
        if (name && !seen.has(name)) { seen.add(name); speakers.push({ entity_id: null, name, image: null }); }
      }
    }
    const entities = (aboutBy.get(id) ?? []).map((a) => ({ id: a.id, name: a.name, type: a.type, image: a.image ?? null, tradable: a.tradable }));
    // A stance whose instrument lost its about edge has nothing left to lean on.
    const stanceOn = r.stance && entities.find((e) => e.id === r.stance_entity_id && e.tradable);
    const rel = (from: Map<string, Row[]>, kind: string) => (from.get(id) ?? []).filter((l) => l.rel === kind).map((l) => String(l.dst_id));
    return {
      id,
      statement: r.statement,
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
      evidence: ev.map(({ speaker_name: _s, ...rest }) => rest),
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

const CLAIM_COLS = `c.id, c.statement, c.stance, c.stance_entity_id, c.certainty, c."condition", c.target, c.prediction, c.target_time::text as target_time,
  to_char(c.first_said_at at time zone 'UTC', ${ISO}) as first_said_at, c.status`;

/** The SQL test for a claim having evidence in a source group, mirroring `sourceGroup` in sources.ts. */
const GROUP_SQL: Record<SourceGroup, string> = {
  live: "s.kind = 'stream'",
  treasury: "s.kind = 'treasury'",
  videos: "s.kind = 'video'",
  macro: "s.kind = 'rss' and s.about is not null",
  crypto: "s.kind not in ('stream', 'treasury', 'video') and not (s.kind = 'rss' and s.about is not null)",
};

/** Live claims, newest first. The cursor is "<iso>|<id>" of the last claim on the previous page. */
export async function listClaims(
  q: {
    cursor?: string | null;
    limit?: number;
    source?: SourceGroup | null;
    q?: string | null;
    /** Only claims this entity voices. */
    speaker?: string | null;
    /** Only claims about this entity. */
    entity?: string | null;
    db?: pg.Pool;
  } = {},
) {
  const db = q.db ?? pool;
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const params: unknown[] = [limit + 1];
  let after = "";
  if (q.cursor) {
    const cut = q.cursor.lastIndexOf("|");
    const at = q.cursor.slice(0, cut), id = q.cursor.slice(cut + 1);
    if (cut > 0 && validCursorTime(at) && ID.test(id)) {
      params.push(at, id);
      after = "and (c.first_said_at, c.id) < ($2::timestamptz, $3::bigint)";
    }
  }
  if (q.source) {
    after += ` and exists (select 1 from edges ev join spans sp on sp.id::text = ev.dst_id join episodes ep on ep.id = sp.episode_id
      join sources s on s.id = ep.source_id
      where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.src_id = c.id::text and ev.retracted_at is null and ${GROUP_SQL[q.source]})`;
  }
  if (q.speaker) {
    params.push(q.speaker);
    after += ` and exists (select 1 from edges v where v.rel = 'voices' and v.src_kind = 'entity' and v.src_id = $${params.length}
      and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null)`;
  }
  if (q.entity) {
    params.push(q.entity);
    after += ` and exists (select 1 from edges a where a.rel = 'about' and a.src_kind = 'claim' and a.src_id = c.id::text
      and a.dst_kind = 'entity' and a.dst_id = $${params.length} and a.retracted_at is null)`;
  }
  const text = q.q?.trim();
  if (text) {
    params.push(`%${text.replace(/[\\%_]/g, "\\$&")}%`);
    const p = `$${params.length}`;
    after += ` and (c.statement ilike ${p} or exists (select 1 from edges a join entities en on en.id = a.dst_id
      where a.rel in ('about', 'voices') and a.src_id = c.id::text and a.src_kind = 'claim' and a.retracted_at is null and en.name ilike ${p})
      or exists (select 1 from edges v join entities en on en.id = v.src_id
      where v.rel = 'voices' and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null and en.name ilike ${p}))`;
  }
  const { rows } = await db.query(
    `select ${CLAIM_COLS} from claims c where c.status = 'live' ${after} order by c.first_said_at desc, c.id desc limit $1`, params);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    schema_version: SCHEMA_VERSION as 2,
    claims: await shape(db, page),
    next_cursor: rows.length > limit && last ? `${last.first_said_at}|${last.id}` : null,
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

export type Voice = {
  id: string;
  name: string;
  type: string;
  said: number;
  about: number;
  lastAt: string;
  latest: string;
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
       (array_agg(h.statement order by h.said desc, h.at desc, h.id desc))[1] as latest,
       ei.image_url as image, p.headline, coalesce(p.roles, '[]') as roles, p.source as profile_source, p.url as profile_url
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
    id: r.id, name: r.name, type: r.type, said: r.said, about: r.about, lastAt: r.last_at, latest: r.latest,
    image: r.image ?? null, headline: r.headline ?? null, roles: r.roles, profileSource: r.profile_source ?? null, profileUrl: r.profile_url ?? null,
  }));
}
