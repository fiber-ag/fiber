import { CaptionSpan, type CaptionKind, type ProposalStatus } from "../contracts";
import type { Queryable } from "../db";

interface SpanRow {
  id: string;
  session_id: string;
  name: string;
  title: string | null;
  text: string;
  t0: number;
  t1: number;
  first_frame_id: string;
  shares: Record<string, number>;
  speaker_id: string | null;
  status: string;
  reason: string | null;
  created_at: Date;
}

const SPAN_COLUMNS = "id, session_id, name, title, text, t0, t1, first_frame_id, shares, speaker_id, status, reason, created_at";
// bigserial and bigint come back as strings from pg.
const toSpan = (row: SpanRow): CaptionSpan =>
  CaptionSpan.parse({ ...row, id: Number(row.id), first_frame_id: Number(row.first_frame_id), created_at: row.created_at.toISOString() });

/** Stores a caption crop with its local OCR text. */
export async function insertFrame(db: Queryable, sessionId: string, input: { t: number; ocrText: string; image: Buffer }): Promise<{ id: number; t: number }> {
  const { rows } = await db.query<{ id: string; t: number }>(
    `insert into caption_frames (session_id, t, ocr_text, image) values ($1, $2, $3, $4) returning id, t`,
    [sessionId, input.t, input.ocrText, input.image],
  );
  return { id: Number(rows[0]!.id), t: rows[0]!.t };
}

/** Keeps the whole picture a crop was cut from. */
export async function setWhole(db: Queryable, frameId: number, frame: Buffer): Promise<void> {
  await db.query(`update caption_frames set frame = $2 where id = $1`, [frameId, frame]);
}

/** Drops the whole pictures kept for crops that were not read as a person's caption. Returns how many. */
export async function dropUnusedWholes(db: Queryable, sessionId: string): Promise<number> {
  const { rowCount } = await db.query(
    `update caption_frames set frame = null
     where session_id = $1 and frame is not null
       and id not in (select frame_id from caption_readings where session_id = $1 and kind = 'person')`,
    [sessionId],
  );
  return rowCount ?? 0;
}

/** The picture that proves a caption name: the whole frame when it was kept, else the crop; null when the frame is not this session's. */
export async function proofImage(db: Queryable, sessionId: string, frameId: number): Promise<Buffer | null> {
  const { rows } = await db.query<{ image: Buffer }>(`select coalesce(frame, image) as image from caption_frames where session_id = $1 and id = $2`, [sessionId, frameId]);
  return rows[0]?.image ?? null;
}

/** The crop's bytes, or null when the frame is not this session's. */
export async function frameImage(db: Queryable, sessionId: string, frameId: number): Promise<Buffer | null> {
  const { rows } = await db.query<{ image: Buffer }>(`select image from caption_frames where session_id = $1 and id = $2`, [sessionId, frameId]);
  return rows[0]?.image ?? null;
}

export interface NewReading {
  frameId: number;
  callId: number | null;
  kind: CaptionKind;
  name: string | null;
  title: string | null;
  text: string | null;
}

/** Stores what the model read in a crop; callId is null when no call was made. */
export async function insertReading(db: Queryable, sessionId: string, input: NewReading): Promise<void> {
  await db.query(
    `insert into caption_readings (session_id, frame_id, call_id, kind, name, title, text) values ($1, $2, $3, $4, $5, $6, $7)`,
    [sessionId, input.frameId, input.callId, input.kind, input.name, input.title, input.text],
  );
}

export interface NewSpan {
  name: string;
  title: string | null;
  text: string;
  t0: number;
  t1: number;
  firstFrameId: number;
  shares: Record<string, number>;
  speakerId: string | null;
  status: ProposalStatus;
  reason: string | null;
}

/** Stores a judged span, accepted or not. */
export async function insertSpan(db: Queryable, sessionId: string, input: NewSpan): Promise<CaptionSpan> {
  const { rows } = await db.query<SpanRow>(
    `insert into caption_spans (session_id, name, title, text, t0, t1, first_frame_id, shares, speaker_id, status, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning ${SPAN_COLUMNS}`,
    [sessionId, input.name, input.title, input.text, input.t0, input.t1, input.firstFrameId, JSON.stringify(input.shares), input.speakerId, input.status, input.reason],
  );
  return toSpan(rows[0]!);
}

/**
 * A speaker's caption spans, newest first: those it spoke in (its key in shares) and those it was the dominant speaker
 * of, for itself and for labels merged straight into it. One hop, like names.forSpeaker.
 */
export async function spansForSpeaker(db: Queryable, sessionId: string, speakerId: string, limit = 20): Promise<CaptionSpan[]> {
  const { rows } = await db.query<SpanRow>(
    `with ids as (
       select $2::text as speaker_id
       union select speaker_id from speakers where session_id = $1 and merged_into = $2
     )
     select ${SPAN_COLUMNS} from caption_spans
     where session_id = $1 and (shares ?| (select array_agg(speaker_id) from ids) or speaker_id in (select speaker_id from ids))
     order by id desc limit $3`,
    [sessionId, speakerId, limit],
  );
  return rows.map(toSpan);
}
