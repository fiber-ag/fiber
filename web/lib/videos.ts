// The Videos pages: every video Fiber holds, whether an operator added its link (the GPU box transcribes it) or a
// followed channel uploaded it (YouTube's captions are fetched). Every query takes its Db, as video-runs.ts does.
import type { Db } from "./box.ts";
import { formatClock, sourceName } from "./format.ts";
import { boxReading, MAX_ATTEMPTS, runState, watchUrl, type Reading, type RunState } from "./video-runs.ts";
import type { Seg } from "./video-transcript.ts";

/** A run's states, plus an upload YouTube has no captions for. */
export type VideoState = RunState | "no_captions";
export type Origin = "link" | "listed";
/** What made, or will make, the transcript: the GPU box (speakers told apart) or YouTube's own captions (one stream of text). */
export type Transcriber = "box" | "captions";

export type VideoCard = {
  videoId: string;
  /** Null for a link the box has not looked up yet. */
  title: string | null;
  channel: string | null;
  origin: Origin;
  state: VideoState;
  by: Transcriber | null;
  images: boolean;
  durationS: number | null;
  publishedAt: string | null;
  /** When the link was added; null for a channel upload. */
  requestedAt: string | null;
  attempts: number;
  error: string | null;
  progress: Reading | null;
  /** Live claims resting on what was said in it, and the voices still standing in its transcript. */
  claims: number;
  speakers: number;
};

export const STATE_LABEL: Record<VideoState, string> = {
  queued: "Queued", running: "Transcribing", done: "Transcribed", failed: "Failed", cancelled: "Cancelled", no_captions: "No captions",
};

/** One line on why a video has no transcript yet; empty once it has one. */
export function waitingLine(v: Pick<VideoCard, "state" | "origin" | "progress" | "attempts">): string {
  const link = v.origin === "link";
  switch (v.state) {
    case "running": {
      if (!v.progress) return "Starting on the GPU box";
      const { readS, durationS } = v.progress;
      if (durationS === null || durationS <= 0) return `Transcribed ${formatClock(readS)}`;
      // The transcript is in; the one pass that tells the speakers apart runs over the whole recording at the end.
      if (readS >= durationS - 5) return "Separating speakers";
      return `Transcribed ${formatClock(readS)} of ${formatClock(durationS)}`;
    }
    case "queued":
      if (!link) return "Waiting for YouTube's captions";
      return v.attempts > 0 ? `Waiting for a slot on the GPU box, try ${v.attempts + 1} of ${MAX_ATTEMPTS}` : "Waiting for a slot on the GPU box";
    case "failed": return link ? "The GPU box could not transcribe it" : "Its captions could not be fetched";
    case "no_captions": return "YouTube has no captions for it";
    case "cancelled": return "Cancelled before it finished";
    default: return "";
  }
}

export type VideoDetail = VideoCard & {
  sourceId: string;
  description: string | null;
  asrModel: string | null;
  /** The session holding the transcript once done, or the one on the box while it runs. */
  sessionId: string | null;
};

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
const OPEN = `(v.origin = 'link' and (v.status = 'pending' or (v.status = 'error' and v.attempts < 3)))`;
const COLS = `v.video_id, v.source_id, v.title, v.channel, v.origin, v.status, v.attempts, v.images, v.error, v.duration_s, v.published_at,
  v.requested_at, v.session_id, v.description, ${OPEN} as open,
  (select s.id from stream_sessions s where s.video_id = v.video_id and s.kind = 'video' and s.status in ('starting', 'live')
     order by s.created_at desc limit 1) as live_session,
  (select s.asr_model from stream_sessions s where s.id = v.session_id) as asr_model,
  (select count(*) from stream_speakers sp where sp.session_id = v.session_id and sp.merged_into is null and not sp.promo)::int as speakers,
  (select count(distinct c.id) from episodes e join spans sp on sp.episode_id = e.id
     join edges ev on ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.dst_id = sp.id::text and ev.retracted_at is null
     join claims c on c.id::text = ev.src_id and c.status = 'live'
     where v.session_id is not null and e.stream_session_id = v.session_id::text)::int as claims`;

function shape(v: any, reading: Map<string, Reading>): VideoDetail {
  const link = v.origin === "link";
  const state: VideoState = link
    ? runState({ status: v.status, attempts: v.attempts, running: v.live_session !== null })
    : v.status === "fetched" ? "done" : v.status === "pending" ? "queued" : v.status === "no_captions" ? "no_captions" : "failed";
  const captions = typeof v.asr_model === "string" && v.asr_model.startsWith("youtube-captions");
  const by: Transcriber | null = state === "done" ? (captions ? "captions" : "box") : link ? "box" : state === "queued" ? "captions" : null;
  return {
    videoId: v.video_id, title: v.title === watchUrl(v.video_id) ? null : v.title, channel: v.channel ?? (link ? null : sourceName(v.source_id)),
    origin: v.origin, state, by, images: v.images, durationS: v.duration_s, publishedAt: iso(v.published_at), requestedAt: iso(v.requested_at),
    attempts: v.attempts, error: v.error, progress: state === "running" ? (reading.get(v.video_id) ?? null) : null, claims: v.claims, speakers: v.speakers,
    sourceId: v.source_id, description: v.description, asrModel: v.asr_model,
    sessionId: state === "running" ? v.live_session : state === "done" ? v.session_id : null,
  };
}

export const VIDEOS_PAGE = 48;
export type VideoQuery = { origin?: Origin | null; q?: string | null; transcribed?: boolean; limit?: number };

/** Runs that are waiting or running first, in the order the box takes them; then everything else, newest first. */
export async function listVideos(db: Db, query: VideoQuery = {}): Promise<{ videos: VideoCard[]; counts: { all: number; link: number; listed: number }; more: boolean }> {
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? VIDEOS_PAGE) || VIDEOS_PAGE, 1), 500);
  const text = query.q?.trim();
  const like = text ? `%${text.replace(/[\\%_]/g, "\\$&")}%` : null;
  // The same filter for the page and for the tab counts, whose parameters start at different numbers.
  const where = (i: number) => `($${i}::text is null or v.title ilike $${i} or v.channel ilike $${i} or v.video_id = $${i + 1}) and (not $${i + 2}::boolean or v.status = 'fetched')`;
  const args = [like, text ?? null, query.transcribed === true];
  const [{ rows }, counts, reading] = await Promise.all([
    db.query(
      `select ${COLS} from videos v where ($1::text is null or v.origin = $1) and ${where(2)}
       order by ${OPEN} desc, case when ${OPEN} then v.requested_at end asc nulls last,
         coalesce(v.requested_at, v.published_at, v.listed_at) desc, v.video_id limit $5`,
      [query.origin ?? null, ...args, limit + 1],
    ),
    db.query(`select v.origin, count(*)::int as n from videos v where ${where(1)} group by v.origin`, args),
    boxReading(db),
  ]);
  const videos = rows.slice(0, limit).map((r: any) => shape(r, reading));
  // Among the open runs, the ones on the box now come before the ones still waiting for a slot.
  const open = videos.filter((v) => v.state === "running" || (v.origin === "link" && v.state === "queued"));
  const ordered = [...open.filter((v) => v.state === "running"), ...open.filter((v) => v.state !== "running"), ...videos.filter((v) => !open.includes(v))];
  const n = (o: Origin) => counts.rows.find((r: any) => r.origin === o)?.n ?? 0;
  return { videos: ordered.map(card), counts: { all: n("link") + n("listed"), link: n("link"), listed: n("listed") }, more: rows.length > limit };
}

function card(v: VideoDetail): VideoCard {
  const { sourceId: _s, description: _d, asrModel: _a, sessionId: _i, ...rest } = v;
  return rest;
}

export async function getVideo(db: Db, videoId: string): Promise<VideoDetail | null> {
  const [{ rows }, reading] = await Promise.all([db.query(`select ${COLS} from videos v where v.video_id = $1`, [videoId]), boxReading(db)]);
  return rows[0] ? shape(rows[0], reading) : null;
}

/** A session's transcript, in the order it was said. */
export async function videoSegments(db: Db, sessionId: string): Promise<Seg[]> {
  const { rows } = await db.query(`select t0, t1, text, speaker from stream_segments where session_id = $1 order by seq`, [sessionId]);
  return rows.map((r: any) => ({ t0: Number(r.t0), t1: Number(r.t1), text: r.text, speaker: r.speaker }));
}

/** The live claims resting on a session's transcript, each with the earliest second it was said at; in the order said. */
export async function videoClaimTimes(db: Db, sessionId: string): Promise<Map<string, number>> {
  const { rows } = await db.query(
    `select c.id, min(sp.t0) as t0 from episodes e join spans sp on sp.episode_id = e.id
       join edges ev on ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.dst_id = sp.id::text and ev.retracted_at is null
       join claims c on c.id::text = ev.src_id and c.status = 'live'
     where e.stream_session_id = $1 group by c.id order by min(sp.t0) nulls last, c.id`,
    [sessionId],
  );
  return new Map(rows.map((r: any) => [String(r.id), Number(r.t0 ?? 0)]));
}
