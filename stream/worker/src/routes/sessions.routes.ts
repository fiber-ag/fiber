import { Router } from "express";

import { listVersions } from "../agents/prompts/registry";
import { CreateSessionBody, ExtractConfig, NameConfig, ReplayBody } from "../contracts";
import type { Queryable } from "../db";
import type { SessionRunner } from "../ingest/session-runner";
import { replayConfig } from "../lib/replay-config";
import { videoIdFromUrl } from "../lib/youtube-id";
import type { Hub } from "../realtime/hub";
import * as segments from "../repositories/segments";
import * as sessions from "../repositories/sessions";
import { type Scheduler, videoConfig } from "../schedule/scheduler";
import { buildSnapshot } from "./snapshot";

export interface SessionsDeps {
  db: Queryable;
  hub: Hub;
  runner: SessionRunner;
  /** Attached to Fiber: a hand-started video run needs a slot the plan has not taken. Null or absent when unattached. */
  scheduler?: Scheduler | null;
}

const HAND_PRIORITY = 100;

/** The same checks for a new session and a replay: a bad key or an unknown prompt version is named in the refusal. */
function configError(config: Record<string, unknown>): string | null {
  const extract = ExtractConfig.safeParse(config);
  if (!extract.success) {
    const issue = extract.error.issues[0];
    return `config.${issue?.path.join(".")}: ${issue?.message}`;
  }
  if (!listVersions("extract").includes(extract.data.extract_prompt)) return `no extract prompt ${extract.data.extract_prompt}`;
  const naming = NameConfig.safeParse(config);
  if (!naming.success) {
    const issue = naming.error.issues[0];
    return `config.${issue?.path.join(".")}: ${issue?.message}`;
  }
  if (!listVersions("name").includes(naming.data.name_prompt)) return `no name prompt ${naming.data.name_prompt}`;
  return null;
}

/**
 * Slots left for a hand-started video run. Every session the runner serves holds one, the plan's and the hand-started
 * alike; the plan's queued videos take a free slot at the next tick, so a caller outside Fiber gets the GPU only when
 * Fiber's own work leaves it idle. Without a scheduler the box does not plan, and nothing is refused.
 */
function freeSlots(scheduler: Scheduler | null | undefined, runner: SessionRunner): number {
  if (!scheduler) return Number.POSITIVE_INFINITY;
  return scheduler.state().slots - runner.live().length;
}

export function sessionsRouter({ db, hub, runner, scheduler }: SessionsDeps): Router {
  const router = Router();

  router.post("/", async (req, res, next) => {
    try {
      const body = CreateSessionBody.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: body.error.issues[0]?.message ?? "invalid body" });
        return;
      }
      if (body.data.url && !videoIdFromUrl(body.data.url)) {
        res.status(400).json({ error: "not a YouTube video URL" });
        return;
      }
      const video = body.data.kind === "video";
      if (video && body.data.source_id) {
        res.status(400).json({ error: "a video run on a source comes from Fiber's plan, not from here" });
        return;
      }
      if (video && freeSlots(scheduler, runner) <= 0) {
        res.status(409).set("retry-after", "60").json({ error: "no free slot: the box is busy, try again later", retryable: true });
        return;
      }
      // A video run gets the plan's settings, whatever the caller sent for them: read from the first second, never
      // extract, separate speakers once over the whole file, name once at the end. Captions are the caller's choice.
      const config: Record<string, unknown> = video
        ? { ...(body.data.config ?? {}), ...videoConfig({ images: body.data.config?.captions === true }) }
        : {
            ...(body.data.config ?? {}),
            ...(body.data.speed !== undefined ? { speed: body.data.speed } : {}),
            // A session on a source is pushed to Fiber, whose timestamps are wall-clock: it reads at the live edge and
            // never extracts claims, whatever the caller sent.
            ...(body.data.source_id ? { live_edge: true, extract: false } : {}),
          };
      const refused = configError(config);
      if (refused) {
        res.status(400).json({ error: refused });
        return;
      }
      const created = await sessions.create(db, { sourceUrl: body.data.url ?? null, sourceFile: body.data.file ?? null, config,
        ...(video ? { kind: "video" as const } : {}),
        // Stored for the operator only: the scheduler ranks a session on a source by that source's priority in the plan,
        // not by this value. One on a planned, enabled source is kept or stopped as that source; one on a source the plan
        // does not list or has disabled is stopped at the scheduler's next tick.
        ...(body.data.source_id ? { sourceId: body.data.source_id, priority: HAND_PRIORITY } : {}),
      });
      res.status(201).json(await runner.start(created.id));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:id/replay", async (req, res, next) => {
    try {
      const body = ReplayBody.safeParse(req.body ?? {});
      if (!body.success) {
        res.status(400).json({ error: body.error.issues[0]?.message ?? "invalid body" });
        return;
      }
      const original = await sessions.get(db, req.params.id);
      if (!original) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      // Its recording is still growing: a replay would stop wherever the file happened to end.
      if (original.status === "starting" || original.status === "live") {
        res.status(409).json({ error: "session is still running" });
        return;
      }
      const config = replayConfig(original.config, body.data.speed ?? 0, body.data.config ?? {});
      const refused = configError(config);
      if (refused) {
        res.status(400).json({ error: refused });
        return;
      }
      const created = await sessions.create(db, { sourceUrl: original.source_url, sourceFile: original.source_file, config, replayOf: original.id });
      res.status(201).json(await runner.start(created.id));
    } catch (error) {
      next(error);
    }
  });

  router.get("/", async (_req, res, next) => {
    try {
      res.json(await sessions.list(db));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const session = await sessions.get(db, req.params.id);
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      // finishing: the session has ended but its final runs (a video run's naming, captions and settling) are still going,
      // so its speakers can still change. A caller waiting for a video run's result waits for this to be false.
      res.json({ ...(await buildSnapshot(db, hub, session)), finishing: runner.finishing(session.id) });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/transcript", async (req, res, next) => {
    try {
      const session = await sessions.get(db, req.params.id);
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      const from = Number(req.query.from ?? 0);
      const to = Number(req.query.to ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isFinite(from) || !Number.isFinite(to)) {
        res.status(400).json({ error: "from and to must be numbers" });
        return;
      }
      res.json(await segments.list(db, session.id, { from, to }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:id/stop", async (req, res, next) => {
    try {
      const session = await sessions.get(db, req.params.id);
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      res.json(await runner.stop(session.id));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
