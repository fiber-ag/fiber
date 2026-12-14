import { ThumbnailPerson } from "../contracts";
import type { Queryable } from "../db";

export interface CardFrame {
  id: number;
  t: number;
  ocrText: string;
  /** Whether the whole picture was kept: only one whose text reads like a person's name is. */
  kept: boolean;
  /** What the vision call read; null until it was read. */
  people: ThumbnailPerson[] | null;
  callId: number | null;
}

interface Row { id: string; t: number; ocr_text: string; kept: boolean; people: unknown[] | null; call_id: string | null }

/** Stores a whole picture the box saw change; frame is null when its text reads like nobody's name. */
export async function insertFrame(db: Queryable, sessionId: string, input: { t: number; ocrText: string; frame: Buffer | null }): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `insert into card_frames (session_id, t, ocr_text, frame) values ($1, $2, $3, $4) returning id`,
    [sessionId, input.t, input.ocrText, input.frame],
  );
  return Number(rows[0]!.id);
}

/** The session's card frames, in time order. */
export async function list(db: Queryable, sessionId: string): Promise<CardFrame[]> {
  const { rows } = await db.query<Row>(
    `select id, t, ocr_text, frame is not null as kept, people, call_id from card_frames where session_id = $1 order by t, id`, [sessionId]);
  return rows.map((r) => ({
    id: Number(r.id), t: r.t, ocrText: r.ocr_text, kept: r.kept,
    people: r.people === null ? null : r.people.map((p) => ThumbnailPerson.parse(p)), callId: r.call_id === null ? null : Number(r.call_id),
  }));
}

/** The kept picture, or null when it was not kept or is not this session's. */
export async function frameImage(db: Queryable, sessionId: string, id: number): Promise<Buffer | null> {
  const { rows } = await db.query<{ frame: Buffer | null }>(`select frame from card_frames where session_id = $1 and id = $2`, [sessionId, id]);
  return rows[0]?.frame ?? null;
}

/** Stores what the vision call read in a frame. */
export async function setPeople(db: Queryable, id: number, people: ThumbnailPerson[], callId: number | null): Promise<void> {
  await db.query(`update card_frames set people = $2, call_id = $3 where id = $1`, [id, JSON.stringify(people), callId]);
}

/** The frames read as printing someone, with their pictures: what Fiber needs to copy a card onto a person. */
export async function printed(db: Queryable, sessionId: string): Promise<{ t: number; image: Buffer; people: ThumbnailPerson[] }[]> {
  const { rows } = await db.query<{ t: number; frame: Buffer; people: unknown[] }>(
    `select t, frame, people from card_frames
     where session_id = $1 and frame is not null and people is not null and jsonb_array_length(people) > 0 order by t, id`, [sessionId]);
  return rows.map((r) => ({ t: r.t, image: r.frame, people: r.people.map((p) => ThumbnailPerson.parse(p)) }));
}
