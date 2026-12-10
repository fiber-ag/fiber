import type { Queryable } from "../db";
import { childLogger } from "../lib/logger";
import type { SessionRunner } from "../ingest/session-runner";
import type { FiberClient, Plan } from "../push/fiber-client";
import * as sessions from "../repositories/sessions";
import { decide, type Decision, type Running } from "./decide";
import type { Probe } from "./probe";
import { videoIdFromUrl } from "../lib/youtube-id";

export interface Scheduler {
  tick(): Promise<Decision | null>;
  start(intervalMs?: number): void;
  /** Resolves once the pass in flight (if any) has finished. Safe to call twice. */
  stop(): Promise<void>;
  /** backoff: sources whose sessions died young, with the earliest time the next start is tried. */
  state(): { slots: number; waiting: string[]; planAt: Date | null; backoff: { sourceId: string; nextAttemptAt: Date }[] };
}

const log = childLogger({ module: "scheduler" });

const INTERVAL_MS = 15_000;
// One liveness probe per source per this window.
const WINDOW_MS = 60_000;
// A session that ends (or a start that throws) within this long of its start backs its source off: 60 s, doubling to
// 30 minutes; a session seen running past it resets the back-off.
const YOUNG_MS = 120_000;
const BACKOFF_MIN_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
// The video a session just ended on cleanly is not started again on the same source for this long: a broadcast that
// ended can still be reported live for a while, and its restart would read it again.
const SAME_VIDEO_MS = 10 * 60_000;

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
  let inflight: Promise<Decision | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let running = false;

  const slotsOf = (): number => (plan ? Math.max(0, Math.min(Math.floor(plan.slots), deps.maxSlots)) : 0);

  async function probeSource(id: string, url: string) {
    const cached = probes.get(id);
    if (cached && cached.url === url && now() - cached.at < WINDOW_MS) return cached;
    let answer: { live: boolean; video_id: string | null };
    try {
      answer = await probe(url);
    } catch {
      answer = { live: false, video_id: null };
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

    let live = new Set<string>();
    const videoIds = new Map<string, string>();
    // One slow probe must not hold up the others; each already answers within its own timeout.
    const enabled = current.sources.filter((s) => s.enabled);
    const probed = await Promise.all(enabled.map((s) => probeSource(s.id, s.url)));
    enabled.forEach((source, i) => {
      const p = probed[i]!;
      if (p.live && p.videoId) {
        live.add(source.id);
        videoIds.set(source.id, p.videoId);
      }
    });

    const runningNow: Running[] = [];
    for (const sessionId of runner.live()) {
      const s = await sessions.get(db, sessionId);
      if (!s?.source_id) continue;
      runningNow.push({ sessionId, sourceId: s.source_id, priority: s.priority ?? 0 });
      // One this scheduler did not start (a hand-started one on a source): its end is noted like any other.
      if (!tracked.has(sessionId)) tracked.set(sessionId, { sourceId: s.source_id, videoId: s.source_url ? videoIdFromUrl(s.source_url) : null, startedAt: null });
    }

    // A source held on its ended video, or backing off, cannot start this tick: it is not offered to decide(), so its
    // slot goes to a waiting source. One that is running keeps competing as before.
    const runningSources = new Set(runningNow.map((r) => r.sourceId));
    live = new Set([...live].filter((id) => runningSources.has(id) || !blocked(id, videoIds.get(id) ?? null)));
    const decision = decide({ slots: slotsOf(), sources: current.sources, live, running: runningNow });
    waiting = decision.waiting;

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
    }),
  };
}
