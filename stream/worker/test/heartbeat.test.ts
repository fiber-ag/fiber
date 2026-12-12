import { afterAll, expect, test } from "vitest";

import { closePool } from "../src/db";
import type { SessionRunner } from "../src/ingest/session-runner";
import { buildHeartbeat, speechHealth } from "../src/push/heartbeat";
import * as outbox from "../src/repositories/outbox";
import * as segments from "../src/repositories/segments";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

type Tx = Parameters<typeof sessions.create>[0];
const STARTED = "2026-12-10T10:00:00.000Z";
const NOW = Date.parse(STARTED) + 180_000;

const runnerOf = (ids: string[]): SessionRunner => ({ start: async () => { throw new Error("no"); }, stop: async () => { throw new Error("no"); }, live: () => ids, finishing: () => false });
const make = async (tx: Tx, sourceId: string | null) => {
  const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", sourceFile: null, config: {}, sourceId });
  await sessions.markStarted(tx, s.id, { startedAt: STARTED, models: {} });
  return s;
};
const build = (tx: Tx, ids: string[], opts: { now?: number; gpu?: { used_mb: number; total_mb: number } | null | "down" } = {}) =>
  buildHeartbeat({
    db: tx, runner: runnerOf(ids), maxSlots: 3, version: "abc123", now: () => opts.now ?? NOW,
    scheduler: { state: () => ({ slots: 2, waiting: ["w1"], planAt: null, backoff: [], refused: [{ sourceId: "bb", since: new Date(NOW - 60_000), nextAttemptAt: new Date(NOW + 240_000) }], queued: ["vq1"], videosRefused: { since: new Date(NOW - 30_000), nextAttemptAt: new Date(NOW + 270_000) } }) },
    speechHealth: async () => (opts.gpu === "down" ? null : { gpu: opts.gpu === undefined ? { used_mb: 100, total_mb: 400 } : opts.gpu }),
  })();

test("lag_s is now minus session start minus the latest segment end, rounded", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx, "src");
    await segments.insert(tx, s.id, { t0: 0, t1: 100, text: "a", words: [] });
    await segments.insert(tx, s.id, { t0: 100, t1: 100.4, text: "b", words: [] });
    const hb = await build(tx, [s.id]);
    expect(hb.running).toEqual([{ session_id: s.id, source_id: "src", lag_s: 80, speakers: 0, kind: "live", video_id: "dQw4w9WgXcQ", progress: null }]);
  });
});

test("lag_s is null without a segment and never negative", async () => {
  await inRollback(async (tx) => {
    const empty = await make(tx, "a");
    const ahead = await make(tx, "b");
    await segments.insert(tx, ahead.id, { t0: 0, t1: 500, text: "x", words: [] });
    const hb = await build(tx, [empty.id, ahead.id]);
    expect(hb.running.find((r) => r.session_id === empty.id)?.lag_s).toBeNull();
    expect(hb.running.find((r) => r.session_id === ahead.id)?.lag_s).toBe(0);
  });
});

test("the heartbeat carries slots, waiting, gpu, version, outbox depth and unmerged speaker counts", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx, "src");
    const hand = await make(tx, null);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 1 });
    await speakers.upsert(tx, s.id, { speakerId: "S2", firstSeenT: 0, lastSeenT: 1 });
    await speakers.markMerged(tx, s.id, "S2", "S1");
    await outbox.append(tx, s.id, [1, 2].map((i) => ({ t0: i, t1: i + 1, speaker_id: "S1", text: "t", end: { segmentId: 1, word: i } })));
    const hb = await build(tx, [s.id, hand.id]);
    expect(hb).toMatchObject({
      // The hand-started session holds a slot too.
      slots_used: 2, queued: ["vq1"], videos_blocked: { since: new Date(NOW - 30_000).toISOString(), next_attempt_at: new Date(NOW + 270_000).toISOString() }, max_slots: 3, gpu_mem_used_mb: 100, gpu_mem_total_mb: 400, version: "abc123", waiting: ["w1"],
      blocked: [{ source_id: "bb", since: new Date(NOW - 60_000).toISOString(), next_attempt_at: new Date(NOW + 240_000).toISOString() }],
      at: new Date(NOW).toISOString(),
    });
    expect(hb.outbox_depth).toBeGreaterThanOrEqual(2);
    expect(hb.running.find((r) => r.session_id === s.id)?.speakers).toBe(1);
    expect(hb.running.find((r) => r.session_id === hand.id)?.source_id).toBeNull();
  });
});

test("the gpu fields are null when speech cannot be asked", async () => {
  await inRollback(async (tx) => {
    const hb = await build(tx, [], { gpu: "down" });
    expect(hb).toMatchObject({ gpu_mem_used_mb: null, gpu_mem_total_mb: null, running: [] });
    expect((await build(tx, [], { gpu: null })).gpu_mem_total_mb).toBeNull();
  });
});

test("speechHealth reads /healthz of the speech host and answers null on any failure", async () => {
  const urls: string[] = [];
  const ok = speechHealth("ws://speech:9000/sessions", (async (u: URL) => {
    urls.push(String(u));
    return new Response(JSON.stringify({ status: "ok", gpu: { used_mb: 5, total_mb: 10 } }), { status: 200 });
  }) as unknown as typeof fetch);
  expect(await ok()).toEqual({ gpu: { used_mb: 5, total_mb: 10 } });
  expect(urls).toEqual(["http://speech:9000/healthz"]);
  const noGpu = speechHealth("ws://speech:9000/sessions", (async () => new Response(JSON.stringify({ status: "ok", gpu: null }), { status: 200 })) as unknown as typeof fetch);
  expect(await noGpu()).toEqual({ gpu: null });
  const bad = speechHealth("ws://speech:9000/sessions", (async () => new Response("no", { status: 500 })) as unknown as typeof fetch);
  expect(await bad()).toBeNull();
  const junk = speechHealth("ws://speech:9000/sessions", (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch);
  expect(await junk()).toBeNull();
  const boom = speechHealth("ws://speech:9000/sessions", (async () => { throw new Error("refused"); }) as unknown as typeof fetch);
  expect(await boom()).toBeNull();
});

test("speechHealth gives up on a host that never answers", async () => {
  const hang = speechHealth(
    "ws://speech:9000/sessions",
    ((_u: URL, init: RequestInit) => new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch,
    30,
  );
  expect(await hang()).toBeNull();
});


test("a video run reports how far its read has got instead of a lag", async () => {
  await inRollback(async (tx) => {
    const v = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", sourceFile: null, config: {}, sourceId: "youtube-links", kind: "video" });
    await sessions.markStarted(tx, v.id, { startedAt: STARTED, models: {} });
    const fresh = await build(tx, [v.id]);
    expect(fresh.running[0]).toMatchObject({ kind: "video", video_id: "dQw4w9WgXcQ", lag_s: null, progress: { read_s: 0, duration_s: null } });
    await sessions.setMedia(tx, v.id, { title: "T", channel: null, channel_id: null, description: null, chapters: [], tags: [], published_at: null, duration_s: 1800 });
    await segments.insert(tx, v.id, { t0: 0, t1: 450.5, text: "a", words: [] });
    const hb = await build(tx, [v.id]);
    expect(hb.running[0]).toMatchObject({ lag_s: null, progress: { read_s: 450.5, duration_s: 1800 } });
    expect(hb.slots_used).toBe(1);
  });
});
