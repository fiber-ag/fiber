import type { PlanVideo } from "../push/fiber-client";

export interface PlanSource { id: string; url: string; priority: number; enabled: boolean }
export interface Running { sessionId: string; sourceId: string; priority: number }
/** A video run in progress; createdAt (ms) orders them, so the newest gives way first. */
export interface RunningVideo { sessionId: string; videoId: string; createdAt: number }
/**
 * stop: session ids; waiting: source ids that are live with no slot. startVideos: queued videos to start, oldest
 * request first; stopVideos: session ids of video runs to end.
 */
export interface Decision { start: PlanSource[]; stop: string[]; waiting: string[]; startVideos: PlanVideo[]; stopVideos: string[] }

/**
 * Pure slot allocation. Live order is priority ascending (1 is highest), then source id. A running source that is
 * enabled keeps competing for a slot even when the probe missed it, so a probe miss never kills a session.
 *
 * Live streams and video runs share the slots. Sessions already running come first: live ones, then videos. A stream
 * that goes live takes a free slot, or the slot of a lower-priority live stream, never a running video's: the video
 * is most of the way to a transcript that stopping it would throw away, and the stream waits at most one video. What
 * is left over goes to queued videos in the order given (oldest request first). A video run is stopped only when its
 * video left the plan (cancelled, or done), or when the slots no longer hold what is running; then videos go before
 * live streams, newest first. `other` is the sessions running outside the plan (started by hand): each holds a slot.
 */
export function decide(input: {
  slots: number; sources: PlanSource[]; live: Set<string>; running: Running[];
  videos?: PlanVideo[]; runningVideos?: RunningVideo[]; other?: number;
}): Decision {
  const total = Math.max(0, Math.floor(input.slots) - Math.max(0, input.other ?? 0));
  const videos = input.videos ?? [];
  const planned = new Set(videos.map((v) => v.video_id));
  const stopVideos: string[] = [];
  const seen = new Set<string>();
  const runs: RunningVideo[] = [];
  for (const r of [...(input.runningVideos ?? [])].sort((a, b) => a.createdAt - b.createdAt)) {
    // A second run of one video is a duplicate and gives its slot back.
    if (!planned.has(r.videoId) || seen.has(r.videoId)) stopVideos.push(r.sessionId);
    else {
      seen.add(r.videoId);
      runs.push(r);
    }
  }
  const ordered = input.sources
    .filter((s) => s.enabled)
    .sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const runningSources = new Set(input.running.map((r) => r.sourceId));
  const liveRunning = Math.min(total, ordered.filter((s) => runningSources.has(s.id)).length);
  const keptVideos = runs.slice(0, Math.max(0, total - liveRunning));
  for (const r of runs.slice(keptVideos.length)) stopVideos.push(r.sessionId);

  const slots = total - keptVideos.length;
  const wanted = ordered.filter((s) => input.live.has(s.id) || runningSources.has(s.id)).slice(0, slots);
  const wantedIds = new Set(wanted.map((s) => s.id));

  const stop: string[] = [];
  const kept = new Set<string>();
  for (const r of input.running) {
    // A second session for a source already kept is a duplicate and gives its slot back.
    if (wantedIds.has(r.sourceId) && !kept.has(r.sourceId)) kept.add(r.sourceId);
    else stop.push(r.sessionId);
  }
  const start = wanted.filter((s) => !kept.has(s.id) && input.live.has(s.id)).slice(0, Math.max(0, slots - kept.size));
  const waiting = ordered.filter((s) => input.live.has(s.id) && !wantedIds.has(s.id)).map((s) => s.id);
  const free = Math.max(0, slots - kept.size - start.length);
  const startVideos = videos.filter((v) => !seen.has(v.video_id)).slice(0, free);
  return { start, stop, waiting, startVideos, stopVideos };
}
