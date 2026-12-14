import type { Db } from '../db/pool.ts';

// A YouTube link an operator adds is run by the stream box (stream/): transcribed, its speakers separated over the
// whole file and named, then pushed to /api/box/ingest. A link is the only way a video comes in: every row of videos
// is one (origin = 'link'). web/lib/video-runs.ts restates this file for the web app.

export const LINKS_SOURCE = 'youtube-links';
const MAX_ATTEMPTS = 3;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const ID = /^[A-Za-z0-9_-]{11}$/;

/** The id of the one video a link names: a watch, youtu.be, /live/ or /shorts/ link. A channel, a playlist or another site gives null. */
export function youtubeVideoId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  let id: string | null = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1] ?? null;
  else if (HOSTS.has(host)) {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length === 1 && parts[0] === 'watch') id = u.searchParams.get('v');
    else if (parts.length === 2 && ['live', 'shorts', 'embed'].includes(parts[0])) id = parts[1];
  }
  return id && ID.test(id) ? id : null;
}

export const watchUrl = (videoId: string) => `https://www.youtube.com/watch?v=${videoId}`;

export type AddResult = 'queued' | 'requeued' | 'already_fetched' | 'rerun';

/**
 * Queues one link. Fiber looks nothing up on YouTube here: the row starts with the link as its title, and the box
 * reports the real title, channel and upload time with the session. A link already waiting keeps its place in the queue.
 */
export async function addLink(db: Db, url: string, opts: { images?: boolean; rerun?: boolean } = {}): Promise<{ videoId: string; result: AddResult }> {
  const videoId = youtubeVideoId(url);
  if (!videoId) throw new Error('not a YouTube video URL');
  const images = opts.images ?? false;
  const made = await db.query(
    `insert into videos (video_id, source_id, title, origin, images, requested_at) values ($1, $2, $3, 'link', $4, now())
     on conflict (video_id) do nothing returning video_id`, [videoId, LINKS_SOURCE, watchUrl(videoId), images]);
  if (made.rowCount) return { videoId, result: 'queued' };
  const { status } = (await db.query('select status from videos where video_id = $1', [videoId])).rows[0];
  if (status === 'fetched' && !opts.rerun) return { videoId, result: 'already_fetched' };
  if (status === 'pending') {
    await db.query('update videos set images = $2 where video_id = $1', [videoId, images]);
    return { videoId, result: 'queued' };
  }
  // A failed or cancelled one gets three fresh tries. So does a fetched one asked to run again (rerun): it keeps its
  // session until the new run is fetched, which then retracts the old run's claims (applyVideoSession, web/lib/box.ts).
  await db.query(
    `update videos set origin = 'link', status = 'pending', attempts = 0, error = null, images = $2, requested_at = now() where video_id = $1`,
    [videoId, images]);
  return { videoId, result: status === 'fetched' ? 'rerun' : 'requeued' };
}

/** Takes a waiting link out of the queue; the box stops its run when the plan no longer lists it. False when there is nothing to cancel. */
export async function cancelLink(db: Db, videoId: string): Promise<boolean> {
  const r = await db.query(
    `update videos set status = 'cancelled' where video_id = $1 and origin = 'link' and status in ('pending', 'error', 'blocked')`, [videoId]);
  return (r.rowCount ?? 0) > 0;
}

/** Deletes a link that was cancelled or failed for good and never gave a transcript, while the box is not running it.
 * A transcribed video owns claims, so it is run again instead. False when there is no such link. */
export async function removeLink(db: Db, videoId: string): Promise<boolean> {
  const r = await db.query(
    `delete from videos v where v.video_id = $1 and v.origin = 'link' and v.session_id is null
       and v.status not in ('fetched', 'pending') and not (v.status = 'error' and v.attempts < $2)
       and not exists (select 1 from stream_sessions s where s.video_id = v.video_id and s.kind = 'video' and s.status in ('starting', 'live'))`,
    [videoId, MAX_ATTEMPTS]);
  return (r.rowCount ?? 0) > 0;
}

// What GET /api/box/plan offers the box: links waiting for a run or a retry, oldest request first. A running one stays
// listed, so a link that leaves this list while it runs was cancelled. web/lib/box.ts runs the same query.
export const PLAN_VIDEOS_SQL = `
  select v.video_id, v.source_id, 'https://www.youtube.com/watch?v=' || v.video_id as url, v.images, v.requested_at
  from videos v
  where v.origin = 'link' and (v.status = 'pending' or (v.status = 'error' and v.attempts < ${MAX_ATTEMPTS}))
  order by v.requested_at nulls last, v.video_id`;

export type QueuedLink = {
  video_id: string; title: string; status: string; images: boolean; attempts: number; error: string | null;
  requested_at: Date | null; session_status: string | null;
};

/** Every link run, newest request first, with the state of its newest session on the box. */
export async function linkQueue(db: Db): Promise<QueuedLink[]> {
  return (await db.query(
    `select v.video_id, v.title, v.status, v.images, v.attempts, v.error, v.requested_at,
            (select s.status from stream_sessions s where s.video_id = v.video_id and s.kind = 'video'
               and s.status in ('starting', 'live') order by s.created_at desc limit 1) as session_status
     from videos v where v.origin = 'link' order by v.requested_at desc nulls last, v.video_id`)).rows;
}
