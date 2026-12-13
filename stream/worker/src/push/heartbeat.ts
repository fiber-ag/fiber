import type { Queryable } from "../db";
import type { SessionRunner } from "../ingest/session-runner";
import type { Scheduler } from "../schedule/scheduler";
import * as outbox from "../repositories/outbox";
import * as segments from "../repositories/segments";
import * as sessions from "../repositories/sessions";
import * as speakers from "../repositories/speakers";
import type { Heartbeat } from "./pusher";

export type SpeechHealth = () => Promise<{ gpu: { used_mb: number; total_mb: number } | null } | null>;

const HEALTH_TIMEOUT_MS = 5_000;

/** GET /healthz of the speech service beside its sessions socket; null on any failure, so a heartbeat never waits on it. */
export function speechHealth(speechWsUrl: string, fetchImpl: typeof fetch = fetch, timeoutMs = HEALTH_TIMEOUT_MS): SpeechHealth {
  const target = new URL(speechWsUrl);
  target.protocol = target.protocol === "wss:" ? "https:" : "http:";
  target.pathname = "/healthz";
  target.search = "";
  target.hash = "";
  return async () => {
    try {
      const res = await fetchImpl(target, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.status !== 200) return null;
      const body = (await res.json()) as { gpu?: { used_mb?: unknown; total_mb?: unknown } | null };
      const gpu = body.gpu;
      return { gpu: gpu && typeof gpu.used_mb === "number" && typeof gpu.total_mb === "number" ? { used_mb: gpu.used_mb, total_mb: gpu.total_mb } : null };
    } catch {
      return null;
    }
  };
}

export interface HeartbeatDeps {
  db: Queryable;
  runner: Pick<SessionRunner, "live">;
  scheduler: Pick<Scheduler, "state">;
  speechHealth: SpeechHealth;
  maxSlots: number;
  version: string;
  now?: () => number;
}

/**
 * The speech 'health' event carries no lag for these sessions, so lag is how far the newest stored segment trails the
 * wall clock: now - (session start + segment end), never negative, null before the first segment.
 */
export function buildHeartbeat(deps: HeartbeatDeps): () => Promise<Heartbeat> {
  const now = deps.now ?? Date.now;
  return async () => {
    const at = now();
    const running: Heartbeat["running"] = [];
    for (const id of deps.runner.live()) {
      const session = await sessions.get(deps.db, id);
      if (!session) continue;
      const end = await segments.lastEnd(deps.db, id);
      const video = session.kind === "video";
      // A video run is read at full speed, so it has no lag: how far the read has got says how it is doing.
      const lag = video || end === null || !session.started_at ? null : Math.max(0, Math.round((at - (Date.parse(session.started_at) + end * 1000)) / 1000));
      const unmerged = (await speakers.list(deps.db, id)).filter((s) => s.merged_into === null).length;
      running.push({
        session_id: id, source_id: session.source_id, lag_s: lag, speakers: unmerged, kind: session.kind, video_id: session.video_id,
        progress: video ? { read_s: end ?? 0, duration_s: session.media?.duration_s ?? null } : null,
      });
    }
    const [health, depths] = await Promise.all([deps.speechHealth().catch(() => null), outbox.depths(deps.db)]);
    const state = deps.scheduler.state();
    return {
      at: new Date(at).toISOString(),
      // Every running session holds a slot: live streams, video runs, and sessions started by hand.
      slots_used: running.length,
      max_slots: deps.maxSlots,
      outbox_depth: depths.reduce((sum, d) => sum + d.depth, 0),
      gpu_mem_used_mb: health?.gpu?.used_mb ?? null,
      gpu_mem_total_mb: health?.gpu?.total_mb ?? null,
      version: deps.version,
      running,
      waiting: state.waiting,
      queued: state.queued,
      videos_blocked: state.videosRefused ? { since: state.videosRefused.since.toISOString(), next_attempt_at: state.videosRefused.nextAttemptAt.toISOString() } : null,
      blocked: state.refused.map((r) => ({ source_id: r.sourceId, since: r.since.toISOString(), next_attempt_at: r.nextAttemptAt.toISOString() })),
    };
  };
}
