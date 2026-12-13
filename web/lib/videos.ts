// The Videos pages: every video Fiber holds. A video comes in one way: an operator adds its link and the GPU box
// transcribes it. Every query takes its Db, as video-runs.ts does.
import type { Db } from "./box.ts";
import { formatClock, sourceName } from "./format.ts";
import { boxReading, LINKS_SOURCE, MAX_ATTEMPTS, runState, watchUrl, type Reading, type RunState } from "./video-runs.ts";
import type { Seg } from "./video-transcript.ts";

export type VideoState = RunState;
/** What made the transcript: the GPU box (speakers told apart), or for a video read before links existed, YouTube's own captions (one stream of text). */
export type Transcriber = "box" | "captions";

export type VideoCard = {
  videoId: string;
  /** Null for a link the box has not looked up yet. */
  title: string | null;
  channel: string | null;
  state: VideoState;
  by: Transcriber;
  images: boolean;
  durationS: number | null;
  publishedAt: string | null;
  /** When the link was added. */
  requestedAt: string | null;
  attempts: number;
  error: string | null;
  progress: Reading | null;
  /** Live claims resting on what was said in it, and the voices still standing in its transcript. */
  claims: number;
  speakers: number;
};

export const STATE_LABEL: Record<VideoState, string> = {
  queued: "Queued", running: "Transcribing", done: "Transcribed", failed: "Failed", cancelled: "Cancelled",
};

/** One line on why a video has no transcript yet; empty once it has one. */
export function waitingLine(v: Pick<VideoCard, "state" | "progress" | "attempts">): string {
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
      return v.attempts > 0 ? `Waiting for a slot on the GPU box, try ${v.attempts + 1} of ${MAX_ATTEMPTS}` : "Waiting for a slot on the GPU box";
    case "failed": return "The GPU box could not transcribe it";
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
const OPEN = `(v.status = 'pending' or (v.status = 'error' and v.attempts < 3))`;
const COLS = `v.video_id, v.source_id, v.title, v.channel, v.status, v.attempts, v.images, v.error, v.duration_s, v.published_at,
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
  const state: VideoState = runState({ status: v.status, attempts: v.attempts, running: v.live_session !== null });
  const captions = state === "done" && typeof v.asr_model === "string" && v.asr_model.startsWith("youtube-captions");
  return {
    // A video read before links existed is filed under its channel's source, which names the channel.
    videoId: v.video_id, title: v.title === watchUrl(v.video_id) ? null : v.title, channel: v.channel ?? (v.source_id === LINKS_SOURCE ? null : sourceName(v.source_id)),
    state, by: captions ? "captions" : "box", images: v.images, durationS: v.duration_s, publishedAt: iso(v.published_at), requestedAt: iso(v.requested_at),
    attempts: v.attempts, error: v.error, progress: state === "running" ? (reading.get(v.video_id) ?? null) : null, claims: v.claims, speakers: v.speakers,
    sourceId: v.source_id, description: v.description, asrModel: v.asr_model,
    sessionId: state === "running" ? v.live_session : state === "done" ? v.session_id : null,
  };
}

export const VIDEOS_PAGE = 48;
export type VideoQuery = { q?: string | null; transcribed?: boolean; limit?: number };

/** Runs that are waiting or running first, in the order the box takes them; then everything else, newest first. */
export async function listVideos(db: Db, query: VideoQuery = {}): Promise<{ videos: VideoCard[]; total: number; more: boolean }> {
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? VIDEOS_PAGE) || VIDEOS_PAGE, 1), 500);
  const text = query.q?.trim();
  const like = text ? `%${text.replace(/[\\%_]/g, "\\$&")}%` : null;
  const where = `($1::text is null or v.title ilike $1 or v.channel ilike $1 or v.video_id = $2) and (not $3::boolean or v.status = 'fetched')`;
  const args = [like, text ?? null, query.transcribed === true];
  const [{ rows }, counts, reading] = await Promise.all([
    db.query(
      `select ${COLS} from videos v where ${where}
       order by ${OPEN} desc, case when ${OPEN} then v.requested_at end asc nulls last,
         coalesce(v.requested_at, v.published_at, v.listed_at) desc, v.video_id limit $4`,
      [...args, limit + 1],
    ),
    db.query(`select count(*)::int as n from videos v where ${where}`, args),
    boxReading(db),
  ]);
  const videos = rows.slice(0, limit).map((r: any) => shape(r, reading));
  // Among the open runs, the ones on the box now come before the ones still waiting for a slot.
  const open = videos.filter((v) => v.state === "running" || v.state === "queued");
  const ordered = [...open.filter((v) => v.state === "running"), ...open.filter((v) => v.state !== "running"), ...videos.filter((v) => !open.includes(v))];
  return { videos: ordered.map(card), total: counts.rows[0]?.n ?? 0, more: rows.length > limit };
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
