import type pg from "pg";
import { pool } from "./db.ts";

export type Verdict = "true" | "false" | "unresolved";

export type PredictionRow = {
  claim_id: string;
  source_kind: "video" | "article" | "x";
  statement: string;
  quote: string | null;
  video_id: string | null;
  video_title: string | null;
  t0: number | null;
  /** The day it was said (UTC), YYYY-MM-DD. */
  said_on: string;
  target_time: string | null;
  /** The date was worked out from a rough horizon ("in the next few years"), not given by the speaker. */
  time_estimated: boolean;
  resolves_if: string | null;
  speaker_id: string | null;
  speaker_name: string | null;
  speaker_image: string | null;
  verdict: Verdict | null;
  verdict_reason: string | null;
  counts: boolean;
};

export type HitRate = { settled: number; hits: number; unresolved: number; open: number; rate: number | null };

export type PredictionTab = "open" | "resolved" | "inconclusive";

/** A percentage is shown only from this many settled predictions. */
export const MIN_SETTLED = 5;

const FROM = `from speaker_predictions p join claims c on c.id = p.claim_id left join videos v on v.video_id = p.video_id
  left join entity_images ei on ei.entity_id = p.speaker_id`;
/** The row's columns; `counted` keeps the speaker only on a row that counts toward a hit rate. */
const columns = (counted: boolean) => {
  const keep = (col: string, as: string) => (counted ? `case when p.counts then ${col} end as ${as}` : `${col} as ${as}`);
  return `p.claim_id::text, p.source_kind, p.statement, p.quote, p.video_id, v.title as video_title, p.t0,
    to_char(c.first_said_at at time zone 'UTC', 'YYYY-MM-DD') as said_on, to_char(p.target_time, 'YYYY-MM-DD') as target_time,
    coalesce((c.prediction->>'time_estimated')::boolean, false) as time_estimated,
    p.resolves_if, ${keep("p.speaker_id", "speaker_id")}, ${keep("p.speaker_name", "speaker_name")}, ${keep("ei.image_url", "speaker_image")},
    p.verdict, p.verdict_reason, p.counts`;
};

// A past-due row with no verdict was never checked, so it is omitted.
const TAB_SQL: Record<PredictionTab, string> = {
  open: `p.verdict is null and (p.target_time is null or p.target_time >= (now() at time zone 'utc')::date)`,
  inconclusive: `p.verdict = 'unresolved'`,
  resolved: `p.verdict in ('true', 'false')`,
};
const order = (tab: PredictionTab) => tab === "open"
  ? "p.target_time nulls last, p.claim_id"
  : "p.target_time desc nulls last, p.claim_id desc";

export const PAGE_SIZE = 20;

export type PredictionFilters = {
  speaker: string;
  topic: string;
  deadline: "any" | "dated" | "undated";
};

export async function predictionPage(tab: PredictionTab, filters: PredictionFilters, page: number, db: pg.Pool = pool) {
  const params: string[] = [];
  const where = ["true"];
  const term = (value: string) => "$" + params.push(value.trim().toLowerCase());
  if (filters.speaker) where.push(`p.counts and strpos(lower(p.speaker_name), ${term(filters.speaker)}) > 0`);
  if (filters.topic) {
    const topic = term(filters.topic);
    where.push(`(strpos(lower(p.statement), ${topic}) > 0 or exists (
      select 1 from edges e join entities t on t.id = e.dst_id
      where e.src_kind = 'claim' and e.src_id = p.claim_id::text and e.rel = 'about'
      and e.dst_kind = 'entity' and e.retracted_at is null and strpos(lower(t.name), ${topic}) > 0))`);
  }
  if (filters.deadline !== "any") where.push(filters.deadline === "dated" ? "p.target_time is not null" : "p.target_time is null");
  const filtered = where.join(" and ");
  const { rows: [counts] } = await db.query<Record<PredictionTab, number>>(
    `select count(*) filter(where ${TAB_SQL.open})::int as open,
       count(*) filter(where ${TAB_SQL.resolved})::int as resolved,
       count(*) filter(where ${TAB_SQL.inconclusive})::int as inconclusive
     from speaker_predictions p where ${filtered}`, params);
  const pages = Math.max(1, Math.ceil(counts[tab] / PAGE_SIZE));
  const current = Number.isSafeInteger(page) ? Math.min(pages, Math.max(1, page)) : 1;
  const { rows } = await db.query<PredictionRow>(
    `select ${columns(true)} ${FROM} where ${TAB_SQL[tab]} and ${filtered}
     order by ${order(tab)} limit ${PAGE_SIZE} offset ${(current - 1) * PAGE_SIZE}`, params);
  return { rows, current, pages, counts };
}

export function videoLink(videoId: string, t0: number | null): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}${t0 === null ? "" : `&t=${Math.floor(t0)}`}`;
}

export function toHitRate(row: { settled: number; hits: number; unresolved: number; open: number } | undefined): HitRate {
  const { settled, hits, unresolved, open } = row ?? { settled: 0, hits: 0, unresolved: 0, open: 0 };
  return { settled, hits, unresolved, open, rate: settled >= MIN_SETTLED ? hits / settled : null };
}

/** Each speaker's hit rate in one query; a speaker with no counted predictions gets zeros. */
export async function hitRates(ids: string[], db: pg.Pool = pool): Promise<Map<string, HitRate>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const { rows } = await db.query(`select speaker_id, settled, hits, unresolved, open from speaker_hit_rates where speaker_id = any($1::text[])`, [unique]);
  const by = new Map(rows.map((r) => [r.speaker_id as string, r]));
  return new Map(unique.map((id) => [id, toHitRate(by.get(id))]));
}

/**
 * Open predictions (soonest target first, undated last) or resolved ones (latest target first). The speaker is named
 * only when the row counts toward a hit rate.
 */
export async function listPredictions(tab: PredictionTab, db: pg.Pool = pool): Promise<PredictionRow[]> {
  const { rows } = await db.query<PredictionRow>(`select ${columns(true)} ${FROM} where ${TAB_SQL[tab]} order by ${order(tab)}`);
  return rows;
}

export async function listSpeakerPredictions(id: string, db: pg.Pool = pool): Promise<PredictionRow[]> {
  const { rows } = await db.query<PredictionRow>(
    `select ${columns(false)} ${FROM} where p.speaker_id = $1 and p.counts order by p.target_time nulls last, p.claim_id`,
    [id],
  );
  return rows;
}

/** The hit rate line: a percentage from 5 settled predictions, counts alone below that. */
export function hitRateLine(h: HitRate): string {
  const parts =
    h.rate !== null
      ? [`${Math.round(h.rate * 100)}%`, `${h.hits} of ${h.settled} came true`]
      : h.settled ? [`${h.settled} settled`] : [];
  if (h.unresolved) parts.push(`${h.unresolved} unresolved`);
  if (h.open) parts.push(`${h.open} open`);
  if (!parts.length) return "No eligible predictions yet";
  return parts.join(" · ");
}
