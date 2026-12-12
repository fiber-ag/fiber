import { Router } from "express";

import { config } from "../config";
import type { Queryable } from "../db";
import type { SessionRunner } from "../ingest/session-runner";
import type { Pusher } from "../push/pusher";
import * as outbox from "../repositories/outbox";
import * as sessions from "../repositories/sessions";
import type { Scheduler } from "../schedule/scheduler";

export interface BoxDeps {
  db: Queryable;
  runner: SessionRunner;
  /** Null (or absent) when the worker runs unattached. */
  scheduler?: Scheduler | null;
  pusher?: Pusher | null;
  /** FIBER_URL and BOX_INGEST_TOKEN are both set. */
  attached?: boolean;
}

/** What this box is doing for Fiber right now. */
export function boxRouter({ db, runner, scheduler, pusher, attached }: BoxDeps): Router {
  const router = Router();

  router.get("/", async (_req, res, next) => {
    try {
      const state = scheduler?.state() ?? null;
      const running = [];
      for (const id of runner.live()) {
        const s = await sessions.get(db, id);
        if (s?.source_id) running.push({ session_id: id, source_id: s.source_id, priority: s.priority, status: s.status, kind: s.kind, video_id: s.video_id });
      }
      res.json({
        slots: state?.slots ?? 0,
        max_slots: config.MAX_SLOTS,
        // Both come from the scheduler: without one the box does not plan.
        running: state ? running : [],
        waiting: state?.waiting ?? [],
        // Videos in the plan with no run yet.
        queued: state?.queued ?? [],
        // Sources whose sessions died soon after starting, and when the next start is tried.
        backoff: (state?.backoff ?? []).map((b) => ({ source_id: b.sourceId, next_attempt_at: b.nextAttemptAt.toISOString() })),
        outbox: await outbox.depths(db),
        set_aside: await outbox.listAside(db),
        last_push_ok_at: pusher?.lastOkAt()?.toISOString() ?? null,
        plan_at: state?.planAt?.toISOString() ?? null,
        attached: attached === true,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
