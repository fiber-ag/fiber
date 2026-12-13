import { ThumbnailPerson } from "../contracts";
import type { Queryable } from "../db";

export interface Thumbnail {
  image: Buffer | null;
  people: ThumbnailPerson[];
  callId: number | null;
}

/** The thumbnail read for this session, or null when it has not been read. */
export async function get(db: Queryable, sessionId: string): Promise<Thumbnail | null> {
  const { rows } = await db.query<{ image: Buffer | null; people: unknown[]; call_id: string | null }>(
    `select image, people, call_id from thumbnails where session_id = $1`, [sessionId]);
  const r = rows[0];
  if (!r) return null;
  return { image: r.image, people: r.people.map((p) => ThumbnailPerson.parse(p)), callId: r.call_id === null ? null : Number(r.call_id) };
}

/** Stores the one reading of a session's thumbnail; a second one is ignored. */
export async function save(db: Queryable, sessionId: string, t: Thumbnail): Promise<void> {
  await db.query(
    `insert into thumbnails (session_id, image, people, call_id) values ($1, $2, $3, $4) on conflict (session_id) do nothing`,
    [sessionId, t.image, JSON.stringify(t.people), t.callId],
  );
}
