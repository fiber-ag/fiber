import { afterAll, expect, test } from "vitest";

import { closePool } from "../src/db";
import { recoverOrphans } from "../src/ingest/recover";
import * as sessions from "../src/repositories/sessions";
import { inRollback } from "./db";

afterAll(closePool);

test("every starting or live session becomes degraded with 'worker restarted', and the count is returned", async () => {
  await inRollback(async (tx) => {
    // Other suites commit rows too; clear whatever is there so the count below is exact.
    await recoverOrphans(tx);
    const starting = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {}, sourceId: "a" });
    const live = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await sessions.markStarted(tx, live.id, { startedAt: "2026-12-10T10:00:00.000Z", models: {} });
    const stopped = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await sessions.setStatus(tx, stopped.id, "stopped");
    expect(await recoverOrphans(tx)).toBe(2);
    for (const id of [starting.id, live.id]) {
      const s = (await sessions.get(tx, id))!;
      expect(s).toMatchObject({ status: "degraded", error: "worker restarted" });
      expect(s.stopped_at).not.toBeNull();
    }
    expect((await sessions.get(tx, stopped.id))).toMatchObject({ status: "stopped", error: null });
    expect(await recoverOrphans(tx)).toBe(0);
  });
});


test("a video run orphaned by a restart is a failed try, unless its speaker pass had landed", async () => {
  await inRollback(async (tx) => {
    const make = () => sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", sourceFile: null, config: {}, sourceId: "youtube-links", kind: "video" });
    const reading = await make();
    const done = await make();
    await sessions.markComplete(tx, done.id);
    const live = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {}, sourceId: "a" });
    await recoverOrphans(tx);
    expect(await sessions.get(tx, reading.id)).toMatchObject({ status: "degraded", error: "worker restarted", error_kind: "failed" });
    expect(await sessions.get(tx, done.id)).toMatchObject({ status: "degraded", error_kind: null, complete: true });
    expect(await sessions.get(tx, live.id)).toMatchObject({ status: "degraded", error_kind: null });
  });
});
