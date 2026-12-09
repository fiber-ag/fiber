import type pg from "pg";
import { pool } from "./db.ts";

export type PredictionRow = {
  claim_id: string;
  statement: string;
  quote: string | null;
  video_id: string;
  t0: number | null;
  target_time: string | null;
  resolves_if: string | null;
  speaker_id: string | null;
  speaker_name: string | null;
  verdict: "true" | "false" | "unresolved" | null;
  verdict_reason: string | null;
  counts: boolean;
};

export type HitRate = { settled: number; hits: number; unresolved: number; open: number; rate: number | null };

/** A percentage is shown only from this many settled predictions. */
export const MIN_SETTLED = 5;

const COLUMNS = `claim_id::text, statement, quote, video_id, t0, to_char(target_time, 'YYYY-MM-DD') as target_time,
  resolves_if, speaker_id, speaker_name, verdict, verdict_reason, counts`;
// The same columns, with the speaker kept only on a row that counts.
const COUNTED_SPEAKER_COLUMNS = COLUMNS.replace(
  "speaker_id, speaker_name",
  "case when counts then speaker_id end as speaker_id, case when counts then speaker_name end as speaker_name",
);

export function videoLink(videoId: string, t0: number | null): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}${t0 === null ? "" : `&t=${Math.floor(t0)}`}`;
}

export function toHitRate(row: { settled: number; hits: number; unresolved: number; open: number } | undefined): HitRate {
  const { settled, hits, unresolved, open } = row ?? { settled: 0, hits: 0, unresolved: 0, open: 0 };
  return { settled, hits, unresolved, open, rate: settled >= MIN_SETTLED ? hits / settled : null };
}

export async function getSpeakerHitRate(id: string): Promise<HitRate> {
  const { rows } = await pool.query(`select settled, hits, unresolved, open from speaker_hit_rates where speaker_id = $1`, [id]);
  return toHitRate(rows[0]);
}

/**
 * Predictions still open: no verdict, and a target date today or later (UTC) or none. A past-due row with no verdict is
 * one that was never checked, so it is not listed. The speaker is named only when the row counts toward a hit rate.
 */
export async function listOpenPredictions(db: pg.Pool = pool): Promise<PredictionRow[]> {
  const { rows } = await db.query<PredictionRow>(
    `select ${COUNTED_SPEAKER_COLUMNS}
     from video_predictions
     where verdict is null and (target_time is null or target_time >= (now() at time zone 'utc')::date)
     order by target_time nulls last, claim_id`,
  );
  return rows;
}

export async function listSpeakerPredictions(id: string, db: pg.Pool = pool): Promise<PredictionRow[]> {
  const { rows } = await db.query<PredictionRow>(
    `select ${COLUMNS} from video_predictions where speaker_id = $1 and counts order by target_time nulls last, claim_id`,
    [id],
  );
  return rows;
}

/** The hit rate line: a percentage from 5 settled predictions, counts alone below that. */
export function hitRateLine(h: HitRate): string {
  const parts =
    h.rate !== null
      ? [`${Math.round(h.rate * 100)}%`, `${h.hits} of ${h.settled} came true`]
      : [`${h.settled} settled`];
  if (h.unresolved) parts.push(`${h.unresolved} unresolved`);
  parts.push(`${h.open} open`);
  return parts.join(" · ");
}
