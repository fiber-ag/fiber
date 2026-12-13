import "server-only";
import { pool } from "./db.ts";
import { sourceName } from "./format.ts";
import { blockedSources, boxOnline, saidAt, sessionQuality, speakerKey, type BoxState, type FeedSpeaker, type FeedTurn, type NameMethod, type SessionQuality } from "./stream-feed.ts";

/** The stream box's transcript turns as a feed, newest first. Recorded videos share the tables and are left out. */

export const PAGE = 50;
const LIVE_MAX = 200;

type TurnRow = { id: string; session_id: string; source_id: string; speaker: string | null; text: string; t0: number; started_at: Date | null; created_at: Date };
const TURN_COLS = `g.id, g.session_id, s.source_id, g.speaker, g.text, g.t0, s.started_at, g.created_at`;
const FROM = `from stream_segments g join stream_sessions s on s.id = g.session_id where s.kind = 'live' and ($1::text is null or s.source_id = $1)`;

const toTurn = (r: TurnRow): FeedTurn => ({
  id: Number(r.id),
  sessionId: r.session_id,
  sourceId: r.source_id,
  label: r.speaker,
  text: r.text,
  at: saidAt(r.started_at, r.t0, r.created_at),
});

/** The page of turns before `before` (a turn id), or the newest page. */
export async function feedPage(source: string | null, before: number | null, limit = PAGE): Promise<FeedTurn[]> {
  const { rows } = await pool.query<TurnRow>(
    `select ${TURN_COLS} ${FROM} and ($2::bigint is null or g.id < $2) order by g.id desc limit $3`,
    [source, before, limit],
  );
  return rows.map(toTurn);
}

/** Turns that arrived after `after`, oldest first, so a client can prepend them in order. */
export async function feedAfter(source: string | null, after: number): Promise<FeedTurn[]> {
  const { rows } = await pool.query<TurnRow>(`select ${TURN_COLS} ${FROM} and g.id > $2 order by g.id limit $3`, [source, after, LIVE_MAX]);
  return rows.map(toTurn);
}

type SpeakerRow = {
  session_id: string; label: string; name: string | null; role: string | null; merged_into: string | null; entity_id: string | null; image_url: string | null;
  method: NameMethod | null; confidence: number | null; evidence: string | null; caption_frame: string | null; promo: boolean;
};
// A retracted name is shown as no name, so nothing that came with it is read either.
const SPEAKER_SELECT = `select sp.session_id, sp.label, sp.merged_into, sp.promo, ei.image_url, cap.frame_id as caption_frame,
    ${["name", "role", "entity_id", "method", "confidence", "evidence"].map((c) => `case when sp.retracted_at is null then sp.${c} end as ${c}`).join(", ")}
  from stream_speakers sp
  left join entity_images ei on ei.entity_id = sp.entity_id and sp.retracted_at is null
  left join speaker_captions cap on cap.session_id = sp.session_id and cap.label = sp.label and sp.retracted_at is null and sp.method in ('caption', 'thumbnail')`;

/** Where the caption crop of a speaker is served; the frame id makes a new crop a new URL. */
export const captionUrl = (sessionId: string, label: string, frame: string) => `/api/streams/caption/${sessionId}/${encodeURIComponent(label)}?f=${frame}`;

const toSpeaker = (r: SpeakerRow): FeedSpeaker => ({
  sessionId: r.session_id,
  label: r.label,
  name: r.name,
  role: r.role,
  mergedInto: r.merged_into,
  promo: r.promo,
  entityId: r.entity_id,
  image: r.image_url,
  method: r.method,
  confidence: r.confidence,
  evidence: r.evidence,
  caption: r.caption_frame === null ? null : captionUrl(r.session_id, r.label, r.caption_frame),
});

export async function speakersFor(sessionIds: string[]): Promise<FeedSpeaker[]> {
  if (sessionIds.length === 0) return [];
  const { rows } = await pool.query<SpeakerRow>(`${SPEAKER_SELECT} where sp.session_id = any($1::uuid[])`, [[...new Set(sessionIds)]]);
  return rows.map(toSpeaker);
}

/** Speakers the box named, renamed or merged after `since`, with the database time to ask from next. */
export async function speakersChangedSince(since: string): Promise<{ speakers: FeedSpeaker[]; now: string }> {
  const [{ rows }, now] = await Promise.all([
    pool.query<SpeakerRow>(`${SPEAKER_SELECT} where sp.updated_at > $1`, [since]),
    dbNow(),
  ]);
  return { speakers: rows.map(toSpeaker), now };
}

/** Naming quality of the newest session of each source that spoke in the last 24 hours. */
export async function feedQuality(source: string | null): Promise<SessionQuality[]> {
  const { rows } = await pool.query<{ id: string; source_id: string; status: string; speaker: string | null; turns: number }>(
    `with latest as (
       select distinct on (s.source_id) s.id, s.source_id, s.status from stream_sessions s
       where s.kind = 'live' and ($1::text is null or s.source_id = $1)
         and exists (select 1 from stream_segments g where g.session_id = s.id and g.created_at > now() - interval '24 hours')
       order by s.source_id, s.started_at desc nulls last, s.created_at desc)
     select l.id, l.source_id, l.status, g.speaker, count(*)::int as turns
     from latest l join stream_segments g on g.session_id = l.id group by l.id, l.source_id, l.status, g.speaker order by l.source_id`,
    [source],
  );
  const speakers = new Map((await speakersFor(rows.map((r) => r.id))).map((s) => [speakerKey(s.sessionId, s.label), s]));
  const bySession = new Map<string, typeof rows>();
  for (const r of rows) bySession.set(r.id, [...(bySession.get(r.id) ?? []), r]);
  return [...bySession.values()].map((rs) =>
    sessionQuality({ sessionId: rs[0].id, sourceId: rs[0].source_id, live: rs[0].status === "live" || rs[0].status === "starting" },
      rs.map((r) => ({ label: r.speaker, turns: r.turns })), speakers));
}

export async function dbNow(): Promise<string> {
  const { rows } = await pool.query<{ now: Date }>(`select now()`);
  return rows[0].now.toISOString();
}

/** Sources with a turn in the last 24 hours, for the filter chips. */
export async function feedSources(): Promise<{ id: string; name: string }[]> {
  const { rows } = await pool.query<{ source_id: string }>(
    `select distinct s.source_id from stream_sessions s
     where s.kind = 'live' and exists (select 1 from stream_segments g where g.session_id = s.id and g.created_at > now() - interval '24 hours')
     order by s.source_id`,
  );
  return rows.map((r) => ({ id: r.source_id, name: sourceName(r.source_id) }));
}

/** What the box said in its newest heartbeat; offline and unblocked if Fiber never heard from one. */
export async function boxState(): Promise<BoxState> {
  const { rows } = await pool.query<{ received_at: Date; payload: unknown }>(`select received_at, payload from box_status order by received_at desc limit 1`);
  const seenAt = rows[0]?.received_at.toISOString() ?? null;
  const online = boxOnline(seenAt, Date.now());
  // A box that stopped reporting says nothing current about YouTube.
  return { online, seenAt, blocked: online ? blockedSources(rows[0]?.payload) : [] };
}

/** Turn ids are positive bigints; anything else means "none". */
export function idParam(raw: string | null): number | null {
  const n = Number(raw);
  return raw !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
}
