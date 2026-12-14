import type { Queryable } from "../db";
import { childLogger } from "../lib/logger";
import type { SessionRunner } from "../ingest/session-runner";
import type { FiberClient, Plan, PlanVideo } from "../push/fiber-client";
import { isRefusal } from "../lib/refusal";
import * as sessions from "../repositories/sessions";
import { decide, type Decision, type Running, type RunningVideo } from "./decide";
import type { Probe } from "./probe";
import { videoIdFromUrl } from "../lib/youtube-id";

export interface Scheduler {
  tick(): Promise<Decision | null>;
  start(intervalMs?: number): void;
  /** Resolves once the pass in flight (if any) has finished. Safe to call twice. */
  stop(): Promise<void>;
  /**
   * backoff: sources whose sessions died young, with the earliest time the next start is tried.
   * refused: sources whose lookup YouTube is refusing, since when, and when it is next asked.
   */
  state(): {
    slots: number; waiting: string[]; planAt: Date | null;
    backoff: { sourceId: string; nextAttemptAt: Date }[];
    refused: { sourceId: string; since: Date; nextAttemptAt: Date }[];
    /** Video ids in the plan with no run yet: waiting for a slot, or held back after a failed try. */
    queued: string[];
    /** Set while YouTube refuses video lookups: no video is started until nextAttemptAt. */
    videosRefused: { since: Date; nextAttemptAt: Date } | null;
  };
}

const log = childLogger({ module: "scheduler" });

const INTERVAL_MS = 15_000;
// One liveness probe per source per this window, and none at all while the source has a running session: every probe
// is a lookup on YouTube, and a steady stream of them from one address gets that address refused.
const WINDOW_MS = 5 * 60_000;
// A lookup YouTube refused is not repeated for this long: 5 minutes, doubling to 2 hours, until one is answered.
const REFUSED_MIN_MS = 5 * 60_000;
const REFUSED_MAX_MS = 2 * 60 * 60_000;
// A session that ends (or a start that throws) within this long of its start backs its source off: 60 s, doubling to
// 30 minutes; a session seen running past it resets the back-off.
const YOUNG_MS = 120_000;
const BACKOFF_MIN_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
// The video a session just ended on cleanly is not started again on the same source for this long: a broadcast that
// ended can still be reported live for a while, and its restart would read it again.
const SAME_VIDEO_MS = 10 * 60_000;
// A video run that ended is not started again until Fiber has its outcome and this long has passed, so the plan read
// next already reflects it: a finished video is gone from it, a failed one is still there for its next try.
const VIDEO_SETTLE_S = 60;

/** How a video run is configured: read from the top at full speed, one whole-file speaker pass, named once at the end. */
export const videoConfig = (v: Pick<PlanVideo, "images">): Record<string, unknown> => ({
  live_edge: false, extract: false, diar_mode: "whole", captions: v.images, cards: v.images, name: false,
});

export function createScheduler(deps: {
  db: Queryable;
  runner: SessionRunner;
  fiber: FiberClient;
  probe: Probe;
  maxSlots: number;
  now?: () => number;
}): Scheduler {
  const { db, runner, fiber, probe } = deps;
  const now = deps.now ?? Date.now;
  let plan: Plan | null = null;
  let planAt: Date | null = null;
  let waiting: string[] = [];
  const probes = new Map<string, { url: string; at: number; live: boolean; videoId: string | null }>();
  // Sessions of a source that are or were running: startedAt is null once one has run past YOUNG_MS (or was found running).
  const tracked = new Map<string, { sourceId: string; videoId: string | null; startedAt: number | null }>();
  const backoff = new Map<string, { until: number; delayMs: number }>();
  const lastEnded = new Map<string, { videoId: string | null; at: number }>();
  const refused = new Map<string, { since: number; until: number; delayMs: number }>();
  // Video runs this scheduler saw running, by session: startedAt is null once one has run past YOUNG_MS (or was found running).
  const trackedVideos = new Map<string, { videoId: string; startedAt: number | null }>();
  const videoBackoff = new Map<string, { until: number; delayMs: number }>();
  let videosRefused: { since: number; until: number; delayMs: number } | null = null;
  let queued: string[] = [];
  let inflight: Promise<Decision | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let running = false;

  const slotsOf = (): number => (plan ? Math.max(0, Math.min(Math.floor(plan.slots), deps.maxSlots)) : 0);

  async function probeSource(id: string, url: string) {
    const cached = probes.get(id);
    if (cached && cached.url === url && now() - cached.at < WINDOW_MS) return cached;
    const wait = refused.get(id);
    if (wait && now() < wait.until) return { url, at: now(), live: false, videoId: null };
    let answer: Awaited<ReturnType<Probe>>;
    try {
      answer = await probe(url);
    } catch {
      answer = { live: false, video_id: null };
    }
    if (answer.blocked) {
      const delayMs = wait ? Math.min(REFUSED_MAX_MS, wait.delayMs * 2) : REFUSED_MIN_MS;
      refused.set(id, { since: wait?.since ?? now(), until: now() + delayMs, delayMs });
      log.warn({ sourceId: id, retryInMs: delayMs }, "YouTube refused the lookup; source not asked again until then");
    } else if (wait) {
      refused.delete(id);
      log.info({ sourceId: id }, "YouTube answers the lookup again");
    }
    // Live without a video id cannot be started.
    const entry = { url, at: now(), live: answer.live && answer.video_id !== null, videoId: answer.video_id };
    probes.set(id, entry);
    return entry;
  }

  /** Backing off, or held on the video it just ended on. */
  function blocked(sourceId: string, videoId: string | null): boolean {
    const waitUntil = backoff.get(sourceId)?.until;
    if (waitUntil !== undefined && now() < waitUntil) return true;
    const ended = lastEnded.get(sourceId);
    return ended !== undefined && ended.videoId === videoId && now() - ended.at < SAME_VIDEO_MS;
  }

  function backOff(sourceId: string): void {
    const prev = backoff.get(sourceId);
    const delayMs = prev ? Math.min(BACKOFF_MAX_MS, prev.delayMs * 2) : BACKOFF_MIN_MS;
    backoff.set(sourceId, { until: now() + delayMs, delayMs });
  }

  function backOffVideo(videoId: string): void {
    const prev = videoBackoff.get(videoId);
    const delayMs = prev ? Math.min(BACKOFF_MAX_MS, prev.delayMs * 2) : BACKOFF_MIN_MS;
    videoBackoff.set(videoId, { until: now() + delayMs, delayMs });
  }

  /**
   * Video runs that left the runner without this scheduler stopping them. One that ended soon after it started and
   * without a transcript backs its video off; one whose error says YouTube refused the lookup holds every video back,
   * 5 minutes doubling to 2 hours, until a video run is seen reading.
   */
  async function noteVideoEnds(): Promise<void> {
    const liveNow = new Set(runner.live());
    for (const [sessionId, t] of trackedVideos) {
      if (liveNow.has(sessionId)) {
        if (t.startedAt !== null && now() - t.startedAt >= YOUNG_MS) {
          t.startedAt = null;
          videoBackoff.delete(t.videoId);
          if (videosRefused) log.info("YouTube answers video lookups again");
          videosRefused = null;
        }
        continue;
      }
      trackedVideos.delete(sessionId);
      const row = await sessions.get(db, sessionId).catch(() => null);
      if (row?.complete) {
        videoBackoff.delete(t.videoId);
        log.info({ sessionId, videoId: t.videoId }, "video run finished");
        continue;
      }
      if (row?.error_kind === "blocked" || isRefusal(row?.error)) {
        const delayMs = videosRefused ? Math.min(REFUSED_MAX_MS, videosRefused.delayMs * 2) : REFUSED_MIN_MS;
        videosRefused = { since: videosRefused?.since ?? now(), until: now() + delayMs, delayMs };
        log.warn({ sessionId, videoId: t.videoId, retryInMs: delayMs }, "YouTube refused a video lookup; no video is started until then");
      } else if (t.startedAt !== null) {
        backOffVideo(t.videoId);
        log.warn({ sessionId, videoId: t.videoId, retryInMs: videoBackoff.get(t.videoId)!.delayMs }, "video run ended soon after it started; video backed off");
      } else {
        log.info({ sessionId, videoId: t.videoId }, "video run ended without a transcript");
      }
    }
  }

  /**
   * A tracked session that left the runner without this scheduler stopping it has ended. Its source is probed afresh
   * before any restart. Only a clean end (stopped, no error: the broadcast is over) holds its video for SAME_VIDEO_MS;
   * any other end (an error, degraded, an unreadable row) is a failure, which a young death backs off and an old one
   * restarts at once.
   */
  async function noteEnds(): Promise<void> {
    const liveNow = new Set(runner.live());
    for (const [sessionId, t] of tracked) {
      if (liveNow.has(sessionId)) {
        if (t.startedAt !== null && now() - t.startedAt >= YOUNG_MS) {
          t.startedAt = null;
          backoff.delete(t.sourceId);
        }
        continue;
      }
      tracked.delete(sessionId);
      probes.delete(t.sourceId);
      const row = await sessions.get(db, sessionId).catch(() => null);
      if (row?.status === "stopped" && row.error === null) lastEnded.set(t.sourceId, { videoId: t.videoId, at: now() });
      if (t.startedAt !== null) {
        backOff(t.sourceId);
        log.warn({ sessionId, sourceId: t.sourceId, retryInMs: backoff.get(t.sourceId)!.delayMs }, "session ended soon after it started; source backed off");
      } else {
        log.info({ sessionId, sourceId: t.sourceId }, "session ended");
      }
    }
    for (const [sourceId, e] of lastEnded) if (now() - e.at >= SAME_VIDEO_MS) lastEnded.delete(sourceId);
  }

  async function runPass(): Promise<Decision | null> {
    // A stop during this pass bumps the generation; what it was about to start must then not start.
    const gen = generation;
    await noteEnds();
    await noteVideoEnds();
    try {
      plan = await fiber.plan();
      planAt = new Date(now());
    } catch (error) {
      log.warn({ err: error instanceof Error ? error.message : String(error) }, "plan fetch failed");
    }
    if (!plan) return null;
    const current = plan;
    const present = new Set(current.sources.map((s) => s.id));
    for (const id of [...probes.keys()]) if (!present.has(id)) probes.delete(id);

    const runningNow: Running[] = [];
    const runningVideos: RunningVideo[] = [];
    // Sessions outside the plan (started by hand, no source): each holds a slot, and none is ever stopped here.
    let other = 0;
    for (const sessionId of runner.live()) {
      const s = await sessions.get(db, sessionId);
      if (!s) continue;
      if (!s.source_id) {
        other++;
        continue;
      }
      if (s.kind === "video") {
        const videoId = s.video_id ?? "";
        runningVideos.push({ sessionId, videoId, createdAt: Date.parse(s.created_at) });
        if (!trackedVideos.has(sessionId)) trackedVideos.set(sessionId, { videoId, startedAt: null });
        continue;
      }
      runningNow.push({ sessionId, sourceId: s.source_id, priority: s.priority ?? 0 });
      // One this scheduler did not start (a hand-started one on a source): its end is noted like any other.
      if (!tracked.has(sessionId)) tracked.set(sessionId, { sourceId: s.source_id, videoId: s.source_url ? videoIdFromUrl(s.source_url) : null, startedAt: null });
    }
    const runningSources = new Set(runningNow.map((r) => r.sourceId));

    let live = new Set<string>();
    const videoIds = new Map<string, string>();
    // A source with a running session is not probed: the session itself sees its broadcast end.
    // One slow probe must not hold up the others; each already answers within its own timeout.
    const idle = current.sources.filter((s) => s.enabled && !runningSources.has(s.id));
    const probed = await Promise.all(idle.map((s) => probeSource(s.id, s.url)));
    idle.forEach((source, i) => {
      const p = probed[i]!;
      if (p.live && p.videoId) {
        live.add(source.id);
        videoIds.set(source.id, p.videoId);
      }
    });

    // A source held on its ended video, or backing off, cannot start this tick: it is not offered to decide(), so its
    // slot goes to a waiting source. One that is running keeps its slot: decide() keeps every running source.
    live = new Set([...live].filter((id) => runningSources.has(id) || !blocked(id, videoIds.get(id) ?? null)));
    // A queued video is offered only when it may start now: not while YouTube refuses video lookups, not while it is
    // backed off, and not while an earlier run of it is still on its way to Fiber. A running one is always listed.
    const planned = current.videos ?? [];
    const runningIds = new Set(runningVideos.map((r) => r.videoId));
    const unsettled = planned.length > 0 ? await sessions.unsettledVideoUrls(db, VIDEO_SETTLE_S) : new Set<string>();
    const holdAll = videosRefused !== null && now() < videosRefused.until;
    const offered = planned.filter((v) => {
      if (runningIds.has(v.video_id)) return true;
      const wait = videoBackoff.get(v.video_id)?.until;
      return !holdAll && !(wait !== undefined && now() < wait) && !unsettled.has(v.url);
    });
    const decision = decide({ slots: slotsOf(), sources: current.sources, live, running: runningNow, videos: offered, runningVideos, other });
    waiting = decision.waiting;
    const startingNow = new Set(decision.startVideos.map((v) => v.video_id));
    queued = planned.filter((v) => !runningIds.has(v.video_id) && !startingNow.has(v.video_id)).map((v) => v.video_id);
    for (const id of [...videoBackoff.keys()]) if (!planned.some((v) => v.video_id === id)) videoBackoff.delete(id);

    let stopFailed = false;
    for (const sessionId of decision.stop) {
      if (gen !== generation) return decision;
      try {
        await runner.stop(sessionId);
        tracked.delete(sessionId);
        log.info({ sessionId }, "session stopped by the plan");
      } catch (error) {
        stopFailed = true;
        log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "stop failed");
      }
    }
    for (const sessionId of decision.stopVideos) {
      if (gen !== generation) return decision;
      try {
        await runner.stop(sessionId);
        trackedVideos.delete(sessionId);
        // Said plainly, so Fiber does not count the stop as a failed try of the video.
        await sessions.setError(db, sessionId, "stopped by the plan", "stopped");
        log.info({ sessionId }, "video run stopped by the plan");
      } catch (error) {
        stopFailed = true;
        log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "stop failed");
      }
    }
    // A session that would not stop still holds its slot: starting the replacement now would run over the ceiling.
    if (stopFailed) return decision;
    for (const source of decision.start) {
      if (gen !== generation) break;
      const videoId = videoIds.get(source.id) ?? null;
      let sessionId: string | null = null;
      try {
        const created = await sessions.create(db, {
          sourceUrl: "https://www.youtube.com/watch?v=" + videoId,
          sourceFile: null,
          config: { live_edge: true, extract: false },
          sourceId: source.id,
          priority: source.priority,
        });
        sessionId = created.id;
        // Stopped while the row was being made: it must not start, and must not hold a slot.
        if (gen !== generation) {
          await sessions.setError(db, created.id, "scheduler stopped").catch(() => undefined);
          break;
        }
        await runner.start(created.id);
        tracked.set(created.id, { sourceId: source.id, videoId, startedAt: now() });
        log.info({ sessionId, sourceId: source.id }, "session started by the plan");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        backOff(source.id);
        log.error({ sourceId: source.id, err: message }, "start failed");
        // The half-made session must not count against the slots.
        if (sessionId) await sessions.setError(db, sessionId, message || "start failed").catch(() => undefined);
      }
    }
    for (const video of decision.startVideos) {
      if (gen !== generation) break;
      let sessionId: string | null = null;
      try {
        const created = await sessions.create(db, { sourceUrl: video.url, sourceFile: null, config: videoConfig(video), sourceId: video.source_id, kind: "video" });
        sessionId = created.id;
        if (gen !== generation) {
          await sessions.setError(db, created.id, "scheduler stopped", "stopped").catch(() => undefined);
          break;
        }
        await runner.start(created.id);
        trackedVideos.set(created.id, { videoId: video.video_id, startedAt: now() });
        log.info({ sessionId, videoId: video.video_id }, "video run started by the plan");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        backOffVideo(video.video_id);
        log.error({ videoId: video.video_id, err: message }, "video start failed");
        // Nothing of the video was read, so this is not one of its three tries: while speech is down or loading its
        // models, a queue of videos must wait, not fail one after another.
        if (sessionId) await sessions.setError(db, sessionId, message || "start failed", isRefusal(message) ? "blocked" : "stopped").catch(() => undefined);
      }
    }
    return decision;
  }

  /** One pass at a time: a call during a pass gets that pass's result. */
  function tick(): Promise<Decision | null> {
    if (inflight) return inflight;
    const p = runPass();
    inflight = p;
    const clear = () => { inflight = null; };
    p.then(clear, clear);
    return p;
  }

  function schedule(gen: number, delayMs: number, intervalMs: number): void {
    timer = setTimeout(async () => {
      timer = null;
      try {
        await tick();
      } catch (error) {
        log.error({ err: error instanceof Error ? error.message : String(error) }, "scheduler tick failed");
      }
      // A stop (or stop and start) during the tick retires this chain.
      if (gen !== generation) return;
      schedule(gen, intervalMs, intervalMs);
    }, delayMs);
  }

  return {
    tick,
    start(intervalMs = INTERVAL_MS) {
      if (running) return;
      running = true;
      schedule(++generation, 0, intervalMs);
    },
    stop() {
      running = false;
      generation++;
      if (timer) clearTimeout(timer);
      timer = null;
      return (inflight ?? Promise.resolve()).then(() => undefined, () => undefined);
    },
    state: () => ({
      slots: slotsOf(), waiting: [...waiting], planAt,
      backoff: [...backoff].filter(([, b]) => b.until > now()).map(([sourceId, b]) => ({ sourceId, nextAttemptAt: new Date(b.until) })),
      refused: [...refused].map(([sourceId, r]) => ({ sourceId, since: new Date(r.since), nextAttemptAt: new Date(r.until) })),
      queued: [...queued],
      videosRefused: videosRefused && videosRefused.until > now() ? { since: new Date(videosRefused.since), nextAttemptAt: new Date(videosRefused.until) } : null,
    }),
  };
}
