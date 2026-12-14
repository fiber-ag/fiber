// Video runs: YouTube links an operator queues for the stream box. Every query takes its Db, as box.ts does, so the
// repo tests run it against a migrated schema. web/ cannot import src/, so the link rule and the add, cancel and
// remove writes restate src/videos/links.ts; video-runs.test.ts and test/video-runs.test.ts pin that the copies agree.
import { BOX_STALE_S, type Db } from "./box.ts";

export const LINKS_SOURCE = "youtube-links";
export const MAX_ATTEMPTS = 3;
const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);
const ID = /^[A-Za-z0-9_-]{11}$/;

/** The id of the one video a link names: a watch, youtu.be, /live/, /shorts/ or /embed/ link. Anything else gives null. */
export function youtubeVideoId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  let id: string | null = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1] ?? null;
  else if (HOSTS.has(host)) {
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length === 1 && parts[0] === "watch") id = u.searchParams.get("v");
    else if (parts.length === 2 && ["live", "shorts", "embed"].includes(parts[0])) id = parts[1];
  }
  return id && ID.test(id) ? id : null;
}

export const watchUrl = (videoId: string) => `https://www.youtube.com/watch?v=${videoId}`;

export type RunState = "queued" | "running" | "done" | "failed" | "cancelled";

/** What a link's row means to the person who added it. A failed try that has tries left is back in the queue. */
export function runState(v: { status: string; attempts: number; running: boolean }): RunState {
  if (v.status === "fetched") return "done";
  if (v.status === "cancelled") return "cancelled";
  const waiting = v.status === "pending" || (v.status === "error" && v.attempts < MAX_ATTEMPTS);
  if (!waiting) return "failed";
  return v.running ? "running" : "queued";
}

export type VideoRun = {
  videoId: string;
  url: string;
  /** Null until the box reports the video's real title. */
  title: string | null;
  channel: string | null;
  state: RunState;
  images: boolean;
  attempts: number;
  /** The last try's error; shown on a queued run too, since it says why the run is being tried again. */
  error: string | null;
  requestedAt: string | null;
  /** Seconds of the recording read so far, from the box's last heartbeat. Null unless running and the box is up. */
  progress: { readS: number; durationS: number | null } | null;
  /** The session on the box while it runs, or the one that holds the transcript once done. */
  sessionId: string | null;
};

// Over runs older than this many are not listed: the page is for watching the queue, not a history.
const FINISHED_SHOWN = 25;
const ORDER: Record<RunState, number> = { running: 0, queued: 1, done: 2, failed: 2, cancelled: 2 };
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export type Reading = { readS: number; durationS: number | null };

/** How far the box has read each video it is running, from its newest heartbeat; empty when the box is not reporting. */
export async function boxReading(db: Db): Promise<Map<string, Reading>> {
  const beat = await db.query(`select payload from box_status where received_at > now() - $1 * interval '1 second' order by received_at desc limit 1`, [BOX_STALE_S]);
  const reading = new Map<string, Reading>();
  const running: unknown = beat.rows[0]?.payload?.running;
  for (const r of Array.isArray(running) ? running : []) {
    const read = num(r?.progress?.read_s);
    if (r?.kind === "video" && typeof r.video_id === "string" && read !== null) reading.set(r.video_id, { readS: read, durationS: num(r.progress.duration_s) });
  }
  return reading;
}

/** Running first, then the queue in the order the box takes it, then the latest finished runs, newest first. */
export async function listRuns(db: Db): Promise<VideoRun[]> {
  const [{ rows }, reading] = await Promise.all([
    db.query(
      `select v.video_id, v.title, v.channel, v.status, v.images, v.attempts, v.error, v.requested_at, v.session_id,
              (select s.id from stream_sessions s where s.video_id = v.video_id and s.kind = 'video'
                 and s.status in ('starting', 'live') order by s.created_at desc limit 1) as live_session
       from videos v where v.origin = 'link' order by v.requested_at nulls last, v.video_id`,
    ),
    boxReading(db),
  ]);
  const runs = rows.map((v: any): VideoRun => {
    const state = runState({ status: v.status, attempts: v.attempts, running: v.live_session !== null });
    return {
      videoId: v.video_id, url: watchUrl(v.video_id), title: v.title === watchUrl(v.video_id) ? null : v.title, channel: v.channel, state,
      images: v.images, attempts: v.attempts, error: v.error, requestedAt: v.requested_at ? new Date(v.requested_at).toISOString() : null,
      progress: state === "running" ? (reading.get(v.video_id) ?? null) : null,
      sessionId: state === "running" ? v.live_session : state === "done" ? v.session_id : null,
    };
  });
  const at = (r: VideoRun) => (r.requestedAt ? Date.parse(r.requestedAt) : 0);
  const open = runs.filter((r) => ORDER[r.state] < 2).sort((a, b) => ORDER[a.state] - ORDER[b.state] || at(a) - at(b));
  const over = runs.filter((r) => ORDER[r.state] === 2).sort((a, b) => at(b) - at(a)).slice(0, FINISHED_SHOWN);
  return [...open, ...over];
}

export type AddResult = "queued" | "requeued" | "already_fetched" | "rerun";

/** Queues one link, as `fiber videos add` does (src/videos/links.ts addLink). Throws "not a YouTube video URL". */
export async function addRun(db: Db, url: string, images: boolean, rerun = false): Promise<{ videoId: string; result: AddResult }> {
  const videoId = youtubeVideoId(url);
  if (!videoId) throw new Error("not a YouTube video URL");
  const made = await db.query(
    `insert into videos (video_id, source_id, title, origin, images, requested_at) values ($1, $2, $3, 'link', $4, now())
     on conflict (video_id) do nothing returning video_id`,
    [videoId, LINKS_SOURCE, watchUrl(videoId), images],
  );
  if (made.rowCount) return { videoId, result: "queued" };
  const { status } = (await db.query("select status from videos where video_id = $1", [videoId])).rows[0];
  if (status === "fetched" && !rerun) return { videoId, result: "already_fetched" };
  if (status === "pending") {
    await db.query("update videos set images = $2 where video_id = $1", [videoId, images]);
    return { videoId, result: "queued" };
  }
  await db.query(
    `update videos set origin = 'link', status = 'pending', attempts = 0, error = null, images = $2, requested_at = now() where video_id = $1`,
    [videoId, images],
  );
  return { videoId, result: status === "fetched" ? "rerun" : "requeued" };
}

/** Takes a waiting link out of the queue; the box stops its run when the plan no longer lists it. False when nothing was waiting. */
export async function cancelRun(db: Db, videoId: string): Promise<boolean> {
  const r = await db.query(`update videos set status = 'cancelled' where video_id = $1 and origin = 'link' and status in ('pending', 'error', 'blocked')`, [videoId]);
  return (r.rowCount ?? 0) > 0;
}

/** Deletes a link that was cancelled or failed for good, so it leaves the videos page. Only one that never gave a
 * transcript and that the box is not running: a transcribed video owns claims, so it is run again instead. False when
 * no such link has the id. */
export async function removeRun(db: Db, videoId: string): Promise<boolean> {
  const r = await db.query(
    `delete from videos v where v.video_id = $1 and v.origin = 'link' and v.session_id is null
       and v.status not in ('fetched', 'pending') and not (v.status = 'error' and v.attempts < $2)
       and not exists (select 1 from stream_sessions s where s.video_id = v.video_id and s.kind = 'video' and s.status in ('starting', 'live'))`,
    [videoId, MAX_ATTEMPTS],
  );
  return (r.rowCount ?? 0) > 0;
}
