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

/** Predictions nobody has settled yet, soonest target first and undated last. */
export async function listOpenPredictions(): Promise<PredictionRow[]> {
  const { rows } = await pool.query<PredictionRow>(
    `select ${COLUMNS} from video_predictions where verdict is null order by target_time nulls last, claim_id`,
  );
  return rows;
}

export async function listSpeakerPredictions(id: string): Promise<PredictionRow[]> {
  const { rows } = await pool.query<PredictionRow>(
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
