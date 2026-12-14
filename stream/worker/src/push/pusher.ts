import type { Queryable } from "../db";
import type { Session } from "../contracts";
import { settleFinal } from "../ingest/settler";
import { childLogger } from "../lib/logger";
import { isRefusal } from "../lib/refusal";
import * as captions from "../repositories/captions";
import * as cards from "../repositories/cards";
import * as thumbnails from "../repositories/thumbnails";
import * as outbox from "../repositories/outbox";
import * as sessions from "../repositories/sessions";
import * as speakers from "../repositories/speakers";
import type { FiberClient, IngestBatch } from "./fiber-client";

// A type alias, so it is assignable to the batch's open heartbeat object.
export type Heartbeat = {
  at: string;
  slots_used: number;
  max_slots: number;
  outbox_depth: number;
  gpu_mem_used_mb: number | null;
  gpu_mem_total_mb: number | null;
  version: string;
  /** progress: a video run only, how many seconds of the file have been read and how long it is. */
  running: {
    session_id: string; source_id: string | null; lag_s: number | null; speakers: number;
    kind: "live" | "video"; video_id: string | null; progress: { read_s: number; duration_s: number | null } | null;
  }[];
  waiting: string[];
  /** Video ids in the plan with no run yet. */
  queued: string[];
  /** Set while YouTube refuses video lookups. */
  videos_blocked: { since: string; next_attempt_at: string } | null;
  /** Sources whose lookup YouTube is refusing. */
  blocked: { source_id: string; since: string; next_attempt_at: string }[];
};

export interface Pusher {
  pushOnce(): Promise<{ sent: number; failed: boolean }>;
  start(intervalMs?: number): void;
  /** Resolves once the pass in flight (if any) has finished. Safe to call twice. */
  stop(): Promise<void>;
  lastOkAt(): Date | null;
}

const log = childLogger({ module: "pusher" });

const INTERVAL_MS = 15_000;
// A session Fiber rejected is tried again after this long: the 400 may have been a source not seeded there yet.
const RETRY_ASIDE_AFTER_S = 600;
const MAX_BATCH = 500;
const MAX_BACKOFF_MS = 120_000;
const DEFAULT_BATCH = 200;
// An ended session whose settler never finished is settled by the sweep after this long, so a late final run is not raced.
const SWEEP_AFTER_S = 60;
// One pass settles at most this many sessions; one whose settle failed waits 5 minutes, doubling up to an hour.
const SWEEP_PER_PASS = 10;
const SWEEP_BACKOFF_MS = 5 * 60_000;
const SWEEP_BACKOFF_MAX_MS = 60 * 60_000;

type Stage = IngestBatch["sessions"][number]["status"];
// The speech link of a degraded session is gone and nothing serves it, so Fiber is told it ended in error.
const stageOf = (s: Session): Stage => {
  if (s.status === "degraded") return "error";
  if (s.status === "stopped") return s.error ? "error" : "stopped";
  return s.status;
};
const isEnded = (s: Session): boolean => s.status === "stopped" || s.status === "degraded";
/** Why a video run ended without a transcript: what was recorded, else read from how it ended. A plain stop is not a failure. */
const errorKindOf = (s: Session): NonNullable<IngestBatch["sessions"][number]["error_kind"]> =>
  s.error_kind ?? (isRefusal(s.error) ? "blocked" : s.status === "degraded" || s.error ? "failed" : "stopped");

export function createPusher(deps: {
  db: Queryable;
  fiber: FiberClient;
  boxId: string;
  heartbeat: () => Promise<Heartbeat>;
  batchSize?: number;
  /** Whether the runner still serves this session or is finishing it; without it the sweep and finalising treat none as live. */
  isLive?: (sessionId: string) => boolean;
  now?: () => number;
}): Pusher {
  const { db, fiber, boxId } = deps;
  const requested = deps.batchSize !== undefined && Number.isFinite(deps.batchSize) ? deps.batchSize : DEFAULT_BATCH;
  const batchSize = Math.min(MAX_BATCH, Math.max(1, Math.floor(requested)));
  let lastOk: Date | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let running = false;
  let delayBase = INTERVAL_MS;
  let inflight: Promise<{ sent: number; failed: boolean }> | null = null;
  const now = deps.now ?? Date.now;
  const backoff = new Map<string, { until: number; delayMs: number }>();
  // The n of each voiceprint Fiber has acknowledged, by "session/speaker": a voiceprint is sent again only once it has
  // grown. Lost on a restart, when each is sent once more; Fiber takes the same voiceprint twice without harm.
  const voicesSent = new Map<string, number>();
  // The same for the picture that named a speaker (the whole frame its caption was on, or the crop when that is all there is): the frame id Fiber has for each "session/speaker".
  const captionsSent = new Map<string, number>();
  // Sessions whose thumbnail Fiber has; it is sent once, with the first batch after it was read.
  const thumbnailsSent = new Set<string>();
  // Sessions whose cards Fiber has; they go once, on the run's last batch, when every card the namer read is stored.
  const cardsSent = new Set<string>();

  /** One pass at a time: a call during a pass gets that pass's result. */
  function pushOnce(): Promise<{ sent: number; failed: boolean }> {
    if (inflight) return inflight;
    const p = runPass().then((result) => {
      if (!result.failed) lastOk = new Date();
      return result;
    });
    inflight = p;
    const clear = () => { inflight = null; };
    p.then(clear, clear);
    return p;
  }

  async function setAside(sessionId: string, reason: string): Promise<void> {
    await outbox.setAside(db, sessionId, reason);
    log.warn({ sessionId, reason }, "session set aside");
  }

  /** Ended sessions whose settler final run never happened (failed start, dead link, throw, restart) are settled here, or they would be pushed for ever. */
  async function sweep(): Promise<void> {
    let ids: string[];
    try {
      ids = await outbox.unsettledEnded(db, { endedBeforeS: SWEEP_AFTER_S });
    } catch (error) {
      log.error({ err: error instanceof Error ? error.message : String(error) }, "sweep query failed");
      return;
    }
    // A session that is no longer a candidate (finalised, or gone) keeps no back-off.
    const candidates = new Set(ids);
    for (const id of backoff.keys()) if (!candidates.has(id)) backoff.delete(id);
    let handled = 0;
    for (const sessionId of ids) {
      if (handled >= SWEEP_PER_PASS) break;
      if (deps.isLive?.(sessionId)) continue;
      const waiting = backoff.get(sessionId);
      if (waiting && waiting.until > now()) continue;
      handled++;
      try {
        await settleFinal(db, sessionId);
        backoff.delete(sessionId);
        log.info({ sessionId }, "settled an ended session whose final run never ran");
      } catch (error) {
        const delayMs = Math.min(SWEEP_BACKOFF_MAX_MS, waiting ? waiting.delayMs * 2 : SWEEP_BACKOFF_MS);
        backoff.set(sessionId, { until: now() + delayMs, delayMs });
        log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "sweep settle failed; retried on a later pass");
      }
    }
  }

  async function runPass(): Promise<{ sent: number; failed: boolean }> {
    let sent = 0;
    // A session whose batch failed is left for the next pass; the others still get their turn, and the pass reports failed.
    let failed = false;
    await sweep();
    let heartbeat: Heartbeat | null = await deps.heartbeat();

    for (const item of await outbox.pending(db, { retryAsideAfterS: RETRY_ASIDE_AFTER_S })) {
      const session = await sessions.get(db, item.session_id);
      if (!session || !session.source_id) continue;
      const sessionId = session.id;
      if (!session.video_id) {
        await setAside(sessionId, "no video id");
        continue;
      }
      let aside = item.aside;
      // Each round sends the session's current state with up to batchSize turns. It ends as soon as a round
      // carries fewer than a full batch, so a round with nothing unsent is the last one.
      for (;;) {
        const current = (await sessions.get(db, sessionId)) ?? session;
        const turns = await outbox.unsent(db, sessionId, batchSize);
        const rows = await speakers.list(db, sessionId);
        const voices = (await speakers.voices(db, sessionId)).filter((v) => voicesSent.get(`${sessionId}/${v.speaker_id}`) !== v.n);
        const crops: IngestBatch["captions"] = [];
        for (const s of rows) {
          if (s.merged_into !== null || s.name_source !== "caption" || s.name_frame_id === null) continue;
          if (captionsSent.get(`${sessionId}/${s.speaker_id}`) === s.name_frame_id) continue;
          const image = await captions.proofImage(db, sessionId, s.name_frame_id);
          if (image) crops.push({ session_id: sessionId, speaker_id: s.speaker_id, frame_id: s.name_frame_id, jpeg_b64: image.toString("base64") });
        }
        let stage = stageOf(current);
        let ended = isEnded(current);
        let error = current.error ?? (current.status === "degraded" ? "speech connection lost" : null);
        const video = current.kind === "video";
        // A video run reaches Fiber as running until the batch that carries its last turn: Fiber takes the first
        // final status as the outcome, and that must not be a transcript with turns still to come.
        let last = false;
        let extra: Partial<IngestBatch["sessions"][number]> = {};
        if (video) {
          last = ended && !deps.isLive?.(sessionId) && (item.settled || (await isSettled(sessionId))) && turns.length < batchSize;
          const m = current.media;
          extra = {
            kind: "video", complete: last && current.complete, error_kind: last && !current.complete ? errorKindOf(current) : null,
            media: m && { title: m.title, channel: m.channel, channel_id: m.channel_id, description: m.description, published_at: m.published_at, duration_s: m.duration_s },
          };
          const thumb = thumbnailsSent.has(sessionId) ? null : await thumbnails.get(db, sessionId);
          if (thumb?.image && thumb.people.length > 0) extra.thumbnail = { jpeg_b64: thumb.image.toString("base64"), people: thumb.people };
          const shown = last && !cardsSent.has(sessionId) ? await cards.printed(db, sessionId) : [];
          if (shown.length > 0) extra.cards = shown.map((c) => ({ t: c.t, jpeg_b64: c.image.toString("base64"), people: c.people }));
          if (!last) {
            stage = current.status === "starting" ? "starting" : "live";
            ended = false;
            error = null;
          } else if (current.complete) {
            // The speaker pass landed, so the transcript is whole whatever happened to the link afterwards.
            stage = "stopped";
            error = null;
          } else {
            stage = "error";
            error = error ?? "stopped before its speakers were separated";
          }
        }
        const batch: IngestBatch = {
          box_id: boxId,
          ...(heartbeat ? { heartbeat } : {}),
          sessions: [{
            id: sessionId, source_id: session.source_id, video_id: session.video_id, status: stage,
            started_at: current.started_at,
            ended_at: ended ? (current.stopped_at ?? new Date().toISOString()) : null,
            error,
            asr_model: current.models.asr ?? null,
            ...extra,
          }],
          speakers: rows.map((s) => ({
            session_id: sessionId, speaker_id: s.speaker_id, merged_into: s.merged_into, name: s.name, role: s.role,
            name_source: s.name_source, confidence: s.name_confidence, evidence: s.name_quote, promo: s.promo,
          })),
          voices: voices.map((v) => ({ session_id: sessionId, ...v })),
          captions: crops,
          turns: turns.map((t) => ({ session_id: sessionId, seq: t.seq, t0: t.t0, t1: t.t1, speaker_id: t.speaker_id, text: t.text })),
        };
        const res = await fiber.ingest(batch);
        if (!res.ok) {
          // Fiber refused this session's batch; other sessions go on. Anything else is retried next pass.
          if (res.status === 400) {
            await setAside(sessionId, res.error);
            break;
          }
          // No answer at all: Fiber is unreachable, so the other sessions would fail the same way.
          if (res.status === 0) return { sent, failed: true };
          log.warn({ sessionId, status: res.status, err: res.error }, "batch failed; session retried next pass");
          failed = true;
          break;
        }
        heartbeat = null;
        for (const v of voices) voicesSent.set(`${sessionId}/${v.speaker_id}`, v.n);
        for (const c of crops) captionsSent.set(`${sessionId}/${c.speaker_id}`, c.frame_id);
        if (extra.thumbnail) thumbnailsSent.add(sessionId);
        if (extra.cards) cardsSent.add(sessionId);
        if (aside) {
          await outbox.clearAside(db, sessionId);
          log.info({ sessionId }, "session no longer set aside");
          aside = false;
        }
        if (turns.length > 0) {
          await outbox.markSent(db, sessionId, turns[turns.length - 1]!.seq);
          sent += turns.length;
        }
        if (turns.length < batchSize) {
          // Final only once the settler will append nothing more, this round left nothing unsent, and no final naming
          // or caption run (the runner's finishing) can still write a name that would then never be sent.
          if (
            isEnded(current) && !deps.isLive?.(sessionId) && (item.settled || (await isSettled(sessionId)))
            && (await outbox.unsent(db, sessionId, 1)).length === 0
            // A video run is final only once a batch has said how it ended.
            && (!video || last)
          ) {
            await outbox.markFinal(db, sessionId);
            for (const sent of [voicesSent, captionsSent]) for (const key of sent.keys()) if (key.startsWith(`${sessionId}/`)) sent.delete(key);
            thumbnailsSent.delete(sessionId);
            cardsSent.delete(sessionId);
          }
          break;
        }
      }
    }

    // Nothing carried the heartbeat (no sessions to push, or all set aside or failed): send it alone.
    if (heartbeat) {
      const res = await fiber.ingest({ box_id: boxId, heartbeat, sessions: [], speakers: [], voices: [], captions: [], turns: [] });
      if (!res.ok) return { sent, failed: true };
    }
    return { sent, failed };
  }

  async function isSettled(sessionId: string): Promise<boolean> {
    return (await outbox.pending(db, { retryAsideAfterS: RETRY_ASIDE_AFTER_S })).some((p) => p.session_id === sessionId && p.settled);
  }

  async function pass(): Promise<boolean> {
    try {
      return !(await pushOnce()).failed;
    } catch (error) {
      log.error({ err: error instanceof Error ? error.message : String(error) }, "push pass failed");
      return false;
    }
  }

  function schedule(gen: number, delayMs: number, failures: number): void {
    timer = setTimeout(async () => {
      timer = null;
      const ok = await pass();
      // A stop (or stop and start) during the pass retires this chain.
      if (gen !== generation) return;
      const next = ok ? 0 : failures + 1;
      schedule(gen, ok ? delayBase : Math.min(delayBase * 2 ** next, MAX_BACKOFF_MS), next);
    }, delayMs);
  }

  return {
    pushOnce,
    start(intervalMs = INTERVAL_MS) {
      if (running) return;
      running = true;
      delayBase = intervalMs;
      schedule(++generation, 0, 0);
    },
    stop() {
      running = false;
      generation++;
      if (timer) clearTimeout(timer);
      timer = null;
      return (inflight ?? Promise.resolve()).then(() => undefined, () => undefined);
    },
    lastOkAt: () => lastOk,
  };
}
