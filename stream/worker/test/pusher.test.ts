import { afterAll, expect, test, vi } from "vitest";

import { closePool } from "../src/db";
import type { FiberClient, IngestBatch, IngestResult } from "../src/push/fiber-client";
import { createPusher, type Heartbeat } from "../src/push/pusher";
import * as calls from "../src/repositories/calls";
import * as captions from "../src/repositories/captions";
import * as outbox from "../src/repositories/outbox";
import * as segments from "../src/repositories/segments";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import * as cards from "../src/repositories/cards";
import * as thumbnails from "../src/repositories/thumbnails";
import { inRollback } from "./db";

afterAll(closePool);

type Tx = Parameters<typeof sessions.create>[0];
let word = 0;
const turn = (i: number, speaker = "S1") => ({ t0: i, t1: i + 1, speaker_id: speaker, text: `turn ${i}`, end: { segmentId: 1, word: word++ } });
const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => turn(from + k));
const make = (tx: Tx, sourceId: string | null = "src", url: string | null = "https://www.youtube.com/watch?v=dQw4w9WgXcQ") =>
  sessions.create(tx, { sourceUrl: url, sourceFile: url ? null : "x.wav", config: {}, sourceId });
const beat = async (): Promise<Heartbeat> => ({
  at: new Date().toISOString(), slots_used: 0, max_slots: 3, outbox_depth: 0, gpu_mem_used_mb: null, gpu_mem_total_mb: null,
  version: "test", running: [], waiting: [], blocked: [], queued: [], videos_blocked: null,
});

/** Records every batch; `answers` is consumed one per call, then everything succeeds. */
function fake(answers: (IngestResult | ((b: IngestBatch) => IngestResult))[] = []) {
  const batches: IngestBatch[] = [];
  const delivered: IngestBatch[] = [];
  const fiber: FiberClient = {
    plan: async () => ({ slots: 2, sources: [] }),
    voices: async () => [],
    async ingest(batch) {
      batches.push(batch);
      const next = answers.shift();
      const res = typeof next === "function" ? next(batch) : (next ?? { ok: true as const, turns: batch.turns.length });
      if (res.ok) delivered.push(batch);
      return res;
    },
  };
  return { fiber, batches, seqs: (id: string) => delivered.flatMap((b) => b.turns.filter((t) => t.session_id === id).map((t) => t.seq)) };
}
const down: IngestResult = { ok: false, status: 0, error: "ECONNREFUSED" };
const pusherFor = (tx: Tx, fiber: FiberClient, batchSize?: number) => createPusher({ db: tx, fiber, boxId: "box", heartbeat: beat, batchSize });
const sentSeq = async (tx: Tx, id: string) => (await tx.query("select sent_seq from push_state where session_id = $1", [id])).rows[0]?.sent_seq;

test("turns go out in order and are marked sent", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 450));
    const f = fake();
    expect(await pusherFor(tx, f.fiber, 200).pushOnce()).toEqual({ sent: 450, failed: false });
    const mine = f.batches.filter((b) => b.sessions.some((x) => x.id === s.id));
    expect(mine.map((b) => b.turns.length)).toEqual([200, 200, 50]);
    expect(f.seqs(s.id)).toEqual(Array.from({ length: 450 }, (_, i) => i + 1));
    expect(await sentSeq(tx, s.id)).toBe(450);
  });
});

test("Fiber down, then back: every seq arrives once, in order", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 5));
    const f = fake([down, down]);
    const pusher = pusherFor(tx, f.fiber, 4);
    expect((await pusher.pushOnce()).failed).toBe(true);
    await outbox.append(tx, s.id, turns(6, 8));
    expect((await pusher.pushOnce()).failed).toBe(true);
    await outbox.append(tx, s.id, turns(9, 10));
    expect((await pusher.pushOnce()).failed).toBe(false);
    expect(f.seqs(s.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await sentSeq(tx, s.id)).toBe(10);
    expect(pusher.lastOkAt()).not.toBeNull();
  });
});

test("a 503, a 413 or a timeout is retried, not set aside", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 2));
    // After a session's 503 or 413 the pass goes on, so the heartbeat it carried is then sent alone (the second answer).
    const hb = { ok: true as const, turns: 0 };
    const f = fake([{ ok: false, status: 503, error: "busy" }, hb, { ok: false, status: 0, error: "aborted" }, { ok: false, status: 413, error: "big" }, hb]);
    const pusher = pusherFor(tx, f.fiber);
    for (let i = 0; i < 3; i++) expect((await pusher.pushOnce()).failed).toBe(true);
    expect((await tx.query("select 1 from push_state where session_id = $1 and set_aside_at is not null", [s.id])).rowCount).toBe(0);
    expect(await pusher.pushOnce()).toEqual({ sent: 2, failed: false });
    expect(f.seqs(s.id).slice(-2)).toEqual([1, 2]);
  });
});

test("a 400 sets one session aside and the other keeps flowing", async () => {
  await inRollback(async (tx) => {
    const a = await make(tx, "src-a");
    const b = await make(tx, "src-b");
    await outbox.append(tx, a.id, turns(1, 2));
    await outbox.append(tx, b.id, turns(1, 3));
    const f = fake();
    const record = f.fiber.ingest;
    f.fiber.ingest = async (batch) => {
      const res = await record(batch);
      return batch.sessions[0]?.id === a.id ? { ok: false, status: 400, error: "unknown source src-a" } : res;
    };
    const pusher = pusherFor(tx, f.fiber);
    const r = await pusher.pushOnce();
    expect(r.failed).toBe(false);
    const reason = (await tx.query("select set_aside_reason from push_state where session_id = $1", [a.id])).rows[0]?.set_aside_reason;
    expect(reason).toBe("unknown source src-a");
    expect(f.seqs(b.id)).toEqual([1, 2, 3]);
    const before = f.batches.length;
    await pusher.pushOnce();
    expect(f.batches.slice(before).some((x) => x.sessions.some((s) => s.id === a.id))).toBe(false);
  });
});

test("a session without a source is never pushed", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx, null);
    await outbox.append(tx, s.id, turns(1, 3));
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    expect(f.batches.some((b) => b.sessions.some((x) => x.id === s.id) || b.turns.some((t) => t.session_id === s.id))).toBe(false);
  });
});

test("a session without a video id is set aside, not sent", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx, "src", null);
    await outbox.append(tx, s.id, turns(1, 2));
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    expect(f.batches.some((b) => b.sessions.some((x) => x.id === s.id))).toBe(false);
    const row = (await tx.query("select set_aside_reason from push_state where session_id = $1", [s.id])).rows[0];
    expect(row?.set_aside_reason).toBe("no video id");
  });
});

test("live is pushed as live, an error end as error, with speakers and the video id", async () => {
  await inRollback(async (tx) => {
    const live = await make(tx, "src-live");
    await sessions.markStarted(tx, live.id, { startedAt: "2026-12-10T10:00:00.000Z", models: { asr: "whisper-x" } });
    await speakers.upsert(tx, live.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    const call = await calls.insert(tx, live.id, {
      step: "name", promptVersion: "v1", model: "haiku", windowT0: 0, windowT1: 180, attempt: 1, input: "x", output: "{}",
      parsed: {}, inputTokens: 1, outputTokens: 1, costUsd: 0, latencyMs: 1, error: null,
    });
    await speakers.setName(tx, live.id, "S1", { name: "Ada", role: "host", confidence: 0.9, quote: "I am Ada", callId: call.id });
    const broken = await make(tx, "src-err");
    await sessions.setError(tx, broken.id, "speech lost");
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    const sentLive = f.batches.flatMap((b) => b.sessions).find((x) => x.id === live.id)!;
    expect(sentLive).toMatchObject({ status: "live", video_id: "dQw4w9WgXcQ", source_id: "src-live", asr_model: "whisper-x", started_at: "2026-12-10T10:00:00.000Z", ended_at: null });
    const sentErr = f.batches.flatMap((b) => b.sessions).find((x) => x.id === broken.id)!;
    expect(sentErr).toMatchObject({ status: "error", error: "speech lost" });
    expect(sentErr.ended_at).not.toBeNull();
    const sp = f.batches.flatMap((b) => b.speakers).find((x) => x.session_id === live.id)!;
    expect(sp).toMatchObject({ speaker_id: "S1", name: "Ada", role: "host", confidence: 0.9, evidence: "I am Ada" });
  });
});

test("an ended, drained session is pushed one last time and then left alone", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 3));
    await sessions.setStatus(tx, s.id, "stopped");
    await outbox.markSettled(tx, s.id);
    const f = fake();
    const pusher = pusherFor(tx, f.fiber);
    await pusher.pushOnce();
    const mine = () => f.batches.filter((b) => b.sessions.some((x) => x.id === s.id));
    expect(mine()).toHaveLength(1);
    expect(mine()[0]!.sessions[0]!.status).toBe("stopped");
    expect((await tx.query("select final_pushed_at from push_state where session_id = $1", [s.id])).rows[0]?.final_pushed_at).not.toBeNull();
    await pusher.pushOnce();
    expect(mine()).toHaveLength(1);
  });
});

test("an ended session is not finalised until the settler has settled it", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 3));
    await sessions.setStatus(tx, s.id, "stopped");
    const f = fake();
    const pusher = pusherFor(tx, f.fiber);
    await pusher.pushOnce();
    expect(f.seqs(s.id)).toEqual([1, 2, 3]);
    const mine = async () => (await outbox.pending(tx)).filter((p) => p.session_id === s.id);
    expect(await mine()).toHaveLength(1);
    // The settler's final run lands after the status change.
    await outbox.append(tx, s.id, turns(4, 5));
    await outbox.markSettled(tx, s.id);
    await pusher.pushOnce();
    expect(f.seqs(s.id)).toEqual([1, 2, 3, 4, 5]);
    expect(await mine()).toEqual([]);
  });
});

test("degraded is pushed as error and counts as ended", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await sessions.markStarted(tx, s.id, { startedAt: "2026-12-10T10:00:00.000Z", models: {} });
    await sessions.setStatus(tx, s.id, "degraded");
    await outbox.append(tx, s.id, turns(1, 2));
    await outbox.markSettled(tx, s.id);
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    const sent = f.batches.flatMap((b) => b.sessions).find((x) => x.id === s.id)!;
    expect(sent).toMatchObject({ status: "error", error: "speech connection lost" });
    expect(sent.ended_at).not.toBeNull();
    expect((await outbox.pending(tx)).some((p) => p.session_id === s.id)).toBe(false);
  });
});

const asideRow = async (tx: Tx, id: string) => (await tx.query("select set_aside_at, set_aside_reason from push_state where session_id = $1", [id])).rows[0];

test("a set-aside session is not retried before 600 s", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 2));
    await outbox.setAside(tx, s.id, "unknown source");
    await tx.query("update push_state set set_aside_at = now() - interval '599 seconds' where session_id = $1", [s.id]);
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    expect(f.seqs(s.id)).toEqual([]);
  });
});

test("a set-aside session is retried after 600 s and cleared when accepted", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 2));
    await outbox.setAside(tx, s.id, "unknown source");
    await tx.query("update push_state set set_aside_at = now() - interval '601 seconds' where session_id = $1", [s.id]);
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    expect(f.seqs(s.id)).toEqual([1, 2]);
    expect(await asideRow(tx, s.id)).toEqual({ set_aside_at: null, set_aside_reason: null });
  });
});

test("a retried set-aside session rejected again is set aside again with a fresh time", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 2));
    await outbox.setAside(tx, s.id, "old reason");
    await tx.query("update push_state set set_aside_at = now() - interval '601 seconds' where session_id = $1", [s.id]);
    const f = fake([{ ok: false, status: 400, error: "still unknown" }]);
    await pusherFor(tx, f.fiber).pushOnce();
    const row = await asideRow(tx, s.id);
    expect(row.set_aside_reason).toBe("still unknown");
    expect((await tx.query("select set_aside_at > now() - interval '60 seconds' as fresh from push_state where session_id = $1", [s.id])).rows[0].fresh).toBe(true);
  });
});

test("concurrent pushOnce calls share one pass", async () => {
  const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  const f = fake();
  const pusher = pusherFor(empty, f.fiber);
  const [a, b] = await Promise.all([pusher.pushOnce(), pusher.pushOnce()]);
  expect(a).toBe(b);
  expect(f.batches).toHaveLength(1);
  await pusher.pushOnce();
  expect(f.batches).toHaveLength(2);
});

test("a second start after stop does not create a second chain of passes", async () => {
  vi.useFakeTimers();
  const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  let calls = 0;
  const fiber: FiberClient = {
    plan: async () => ({ slots: 1, sources: [] }),
    voices: async () => [],
    async ingest() {
      calls++;
      await new Promise((r) => setTimeout(r, 500));
      return { ok: true, turns: 0 };
    },
  };
  const pusher = pusherFor(empty, fiber);
  try {
    pusher.start(1000);
    await vi.advanceTimersByTimeAsync(100); // first pass in flight
    pusher.stop();
    pusher.start(1000); // new chain while the old pass is still running
    await vi.advanceTimersByTimeAsync(500); // the old pass ends; only the new chain may schedule the next one
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    pusher.stop();
    // One pass every 1.5 s at best (500 ms pass + 1 s wait): a doubled chain would roughly double this.
    expect(calls).toBeLessThanOrEqual(8);
    expect(calls).toBeGreaterThanOrEqual(5);
  } finally {
    pusher.stop();
    vi.useRealTimers();
  }
});

test("a live session with nothing unsent is not marked final", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 1));
    const f = fake();
    const pusher = pusherFor(tx, f.fiber);
    await pusher.pushOnce();
    await pusher.pushOnce();
    expect(f.batches.filter((b) => b.sessions.some((x) => x.id === s.id)).length).toBe(2);
    expect((await tx.query("select final_pushed_at from push_state where session_id = $1", [s.id])).rows[0]?.final_pushed_at).toBeNull();
  });
});

test("the heartbeat rides on the first batch only, and goes alone when nothing is pending", async () => {
  await inRollback(async (tx) => {
    const a = await make(tx, "src-a");
    const b = await make(tx, "src-b");
    await outbox.append(tx, a.id, turns(1, 1));
    await outbox.append(tx, b.id, turns(1, 1));
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    expect(f.batches.filter((x) => x.heartbeat).length).toBe(1);
    expect(f.batches[0]!.heartbeat).toBeDefined();
  });
  // Nothing of ours pending: complete every session in the database view by using a pusher over an empty fake db.
  const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  const f = fake();
  await pusherFor(empty, f.fiber).pushOnce();
  expect(f.batches).toHaveLength(1);
  expect(f.batches[0]).toMatchObject({ box_id: "box", sessions: [], speakers: [], turns: [] });
  expect(f.batches[0]!.heartbeat).toBeDefined();
});

test("a heartbeat that failed is retried on the next pass", async () => {
  const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  const f = fake([down]);
  const pusher = pusherFor(empty, f.fiber);
  expect((await pusher.pushOnce()).failed).toBe(true);
  expect(pusher.lastOkAt()).toBeNull();
  expect((await pusher.pushOnce()).failed).toBe(false);
  expect(f.batches).toHaveLength(2);
});

test("a fiber that always answers ok cannot spin a pass", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await outbox.append(tx, s.id, turns(1, 3));
    const f = fake(Array.from({ length: 50 }, () => ({ ok: true as const, turns: 0 })));
    await pusherFor(tx, f.fiber, 2).pushOnce();
    expect(f.batches.length).toBeLessThan(10);
  });
});

// The timer tests use a stub db with no sessions, so a pass is only a heartbeat.
test("start runs passes on the interval, backs off after failures and resets; stop ends it", async () => {
  vi.useFakeTimers();
  const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  const f = fake([down, down]);
  const pusher = pusherFor(empty, f.fiber);
  try {
    pusher.start(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.batches).toHaveLength(1); // fails
    await vi.advanceTimersByTimeAsync(1999);
    expect(f.batches).toHaveLength(1); // backed off to 2 s
    await vi.advanceTimersByTimeAsync(1);
    expect(f.batches).toHaveLength(2); // fails again
    await vi.advanceTimersByTimeAsync(3999);
    expect(f.batches).toHaveLength(2); // 4 s
    await vi.advanceTimersByTimeAsync(1);
    expect(f.batches).toHaveLength(3); // succeeds
    await vi.advanceTimersByTimeAsync(999);
    expect(f.batches).toHaveLength(3); // back to 1 s
    await vi.advanceTimersByTimeAsync(1);
    expect(f.batches).toHaveLength(4);
    pusher.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.batches).toHaveLength(4);
  } finally {
    pusher.stop();
    vi.useRealTimers();
  }
});

test("passes never overlap", async () => {
  vi.useFakeTimers();
  const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  let inflight = 0;
  let peak = 0;
  let calls = 0;
  const fiber: FiberClient = {
    plan: async () => ({ slots: 1, sources: [] }),
    voices: async () => [],
    async ingest() {
      calls++;
      inflight++;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 5000));
      inflight--;
      return { ok: true, turns: 0 };
    },
  };
  const pusher = pusherFor(empty, fiber);
  try {
    pusher.start(100);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(peak).toBe(1);
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThan(10);
  } finally {
    pusher.stop();
    vi.useRealTimers();
  }
});


const endedAgo = async (tx: Tx, id: string, status: "stopped" | "degraded", secs: number) =>
  tx.query("update sessions set status = $2, stopped_at = now() - make_interval(secs => $3::float8) where id = $1", [id, status, secs]);
const pushState = async (tx: Tx, id: string) => (await tx.query("select settled_at, final_pushed_at from push_state where session_id = $1", [id])).rows[0];
const withSegments = async (tx: Tx, id: string) => {
  await segments.insert(tx, id, { t0: 0, t1: 5, text: "hello there", words: [{ w: "hello", t0: 0, t1: 2, p: 1, speaker_id: "S1" }, { w: "there", t0: 2, t1: 5, p: 1, speaker_id: "S1" }] });
};

test("the sweep settles and finalises a session that ended more than 60 s ago without a final run", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await withSegments(tx, s.id);
    await endedAgo(tx, s.id, "stopped", 120);
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    expect(f.seqs(s.id)).toEqual([1]);
    const state = await pushState(tx, s.id);
    expect(state.settled_at).not.toBeNull();
    expect(state.final_pushed_at).not.toBeNull();
  });
});

test("the sweep also settles a degraded session, and skips a live one, a recent one and one without a source", async () => {
  await inRollback(async (tx) => {
    const degraded = await make(tx);
    const live = await make(tx);
    const recent = await make(tx);
    const noSource = await make(tx, null);
    for (const s of [degraded, live, noSource]) await endedAgo(tx, s.id, "degraded", 120);
    await endedAgo(tx, recent.id, "stopped", 10);
    const f = fake();
    const pusher = createPusher({ db: tx, fiber: f.fiber, boxId: "box", heartbeat: beat, isLive: (id) => id === live.id });
    await pusher.pushOnce();
    expect((await pushState(tx, degraded.id)).settled_at).not.toBeNull();
    expect(await pushState(tx, live.id)).toBeUndefined();
    expect(await pushState(tx, recent.id)).toBeUndefined();
    expect(await pushState(tx, noSource.id)).toBeUndefined();
  });
});

test("without isLive the sweep treats nothing as live", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await endedAgo(tx, s.id, "stopped", 120);
    await pusherFor(tx, fake().fiber).pushOnce();
    expect((await pushState(tx, s.id)).settled_at).not.toBeNull();
  });
});

test("a failed sweep settle is logged and retried on a later pass", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await withSegments(tx, s.id);
    await endedAgo(tx, s.id, "stopped", 120);
    let broken = true;
    const flaky = new Proxy(tx, {
      get: (target, prop, receiver) =>
        prop === "query"
          ? (text: string, ...rest: unknown[]) =>
              broken && typeof text === "string" && text.includes("insert into outbox_turns") ? Promise.reject(new Error("append failed")) : (target.query as Function)(text, ...rest)
          : Reflect.get(target, prop, receiver),
    });
    const f = fake();
    let clock = 1_000_000;
    const pusher = createPusher({ db: flaky, fiber: f.fiber, boxId: "box", heartbeat: beat, now: () => clock });
    expect((await pusher.pushOnce()).failed).toBe(false);
    expect((await pushState(tx, s.id))?.settled_at ?? null).toBeNull();
    broken = false;
    clock += 5 * 60_000 + 1; // past the back-off
    await pusher.pushOnce();
    expect((await pushState(tx, s.id)).settled_at).not.toBeNull();
    expect(f.seqs(s.id)).toEqual([1]);
  });
});

test("batchSize is clamped to 1..500 and a non-finite one falls back to 200", async () => {
  const sizes = async (n: number, batchSize: number) =>
    inRollback(async (tx) => {
      const s = await make(tx);
      await outbox.append(tx, s.id, turns(1, n));
      const f = fake();
      await pusherFor(tx, f.fiber, batchSize).pushOnce();
      return f.batches.filter((b) => b.sessions.some((x) => x.id === s.id)).map((b) => b.turns.length);
    });
  // A round with nothing left ends the session's pass, so the last one is empty.
  expect(await sizes(3, 0)).toEqual([1, 1, 1, 0]);
  expect(await sizes(3, -5)).toEqual([1, 1, 1, 0]);
  expect(await sizes(501, 100_000)).toEqual([500, 1]);
  expect(await sizes(201, Number.NaN)).toEqual([200, 1]);
  expect(await sizes(201, Number.POSITIVE_INFINITY)).toEqual([200, 1]);
});

/** A db whose final-run insert fails while `broken`, counting the attempts. */
function flakyDb(tx: Tx) {
  const state = { broken: true, attempts: 0 };
  const db = new Proxy(tx, {
    get: (target, prop, receiver) =>
      prop === "query"
        ? (text: string, ...rest: unknown[]) => {
            if (typeof text === "string" && text.includes("insert into outbox_turns")) {
              state.attempts++;
              if (state.broken) return Promise.reject(new Error("append failed"));
            }
            return (target.query as Function)(text, ...rest);
          }
        : Reflect.get(target, prop, receiver),
  });
  return { db, state };
}

test("a failing final settle is not retried on the next pass", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await withSegments(tx, s.id);
    await endedAgo(tx, s.id, "stopped", 120);
    const { db, state } = flakyDb(tx);
    let clock = 1_000_000;
    const pusher = createPusher({ db, fiber: fake().fiber, boxId: "box", heartbeat: beat, now: () => clock });
    await pusher.pushOnce();
    expect(state.attempts).toBe(1);
    clock += 15_000;
    await pusher.pushOnce();
    expect(state.attempts).toBe(1);
  });
});

test("a failing final settle is retried after the back-off, which doubles up to an hour", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await withSegments(tx, s.id);
    await endedAgo(tx, s.id, "stopped", 120);
    const { db, state } = flakyDb(tx);
    let clock = 1_000_000;
    const pusher = createPusher({ db, fiber: fake().fiber, boxId: "box", heartbeat: beat, now: () => clock });
    await pusher.pushOnce();
    clock += 5 * 60_000 - 1;
    await pusher.pushOnce();
    expect(state.attempts).toBe(1);
    clock += 2;
    await pusher.pushOnce();
    expect(state.attempts).toBe(2);
    // The second failure waits 10 minutes.
    clock += 9 * 60_000;
    await pusher.pushOnce();
    expect(state.attempts).toBe(2);
    clock += 2 * 60_000;
    await pusher.pushOnce();
    expect(state.attempts).toBe(3);
    // Once it works the session is settled and finalised.
    state.broken = false;
    clock += 3 * 60 * 60_000;
    await pusher.pushOnce();
    expect((await pushState(tx, s.id)).settled_at).not.toBeNull();
  });
});

test("at most 10 sessions are swept in one pass, and a backing-off one does not hide the rest", async () => {
  await inRollback(async (tx) => {
    const ids: string[] = [];
    // Older than anything committed by other suites, so these come first.
    for (let i = 0; i < 12; i++) {
      const s = await make(tx);
      await endedAgo(tx, s.id, "stopped", 10 * 365 * 86_400 - i);
      ids.push(s.id);
    }
    const settledCount = async () => Number((await tx.query("select count(*) from push_state where settled_at is not null and session_id = any($1::uuid[])", [ids])).rows[0].count);
    const pusher = createPusher({ db: tx, fiber: fake().fiber, boxId: "box", heartbeat: beat });
    await pusher.pushOnce();
    expect(await settledCount()).toBe(10);
    await pusher.pushOnce();
    expect(await settledCount()).toBe(12);
  });
});

test("stop resolves once the pass in flight has finished", async () => {
  vi.useFakeTimers();
  const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fiber: FiberClient = {
    plan: async () => ({ slots: 1, sources: [] }),
    voices: async () => [],
    ingest: async () => {
      await gate;
      return { ok: true, turns: 0 };
    },
  };
  const pusher = pusherFor(empty, fiber);
  try {
    pusher.start(1000);
    await vi.advanceTimersByTimeAsync(10);
    let stopped = false;
    const stopping = pusher.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    await pusher.stop(); // safe twice
  } finally {
    release();
    await pusher.stop();
    vi.useRealTimers();
  }
});

test("a back-off entry is dropped once its session is no longer a candidate", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await withSegments(tx, s.id);
    await endedAgo(tx, s.id, "stopped", 120);
    const { db, state } = flakyDb(tx);
    const pusher = createPusher({ db, fiber: fake().fiber, boxId: "box", heartbeat: beat, now: () => 1_000_000 });
    await pusher.pushOnce();
    expect(state.attempts).toBe(1);
    await outbox.markFinal(tx, s.id); // no longer a candidate: the pass prunes its entry
    await pusher.pushOnce();
    await tx.query("delete from push_state where session_id = $1", [s.id]); // a candidate again, at the same clock
    await pusher.pushOnce();
    expect(state.attempts).toBe(2);
  });
});

/** a, then b, in the order the pass takes them (created_at ties inside one transaction). */
async function twoInOrder(tx: Tx) {
  const a = await make(tx, "src-a");
  const b = await make(tx, "src-b");
  await tx.query("update sessions set created_at = now() - interval '20 years' where id = $1", [a.id]);
  await tx.query("update sessions set created_at = now() - interval '19 years' where id = $1", [b.id]);
  await outbox.append(tx, a.id, turns(1, 2));
  await outbox.append(tx, b.id, turns(1, 3));
  return { a, b };
}

test("a session whose batch keeps failing with a 500 does not stop the others, and the pass still fails", async () => {
  await inRollback(async (tx) => {
    const { a, b } = await twoInOrder(tx);
    const f = fake();
    const record = f.fiber.ingest;
    let toA = 0;
    f.fiber.ingest = async (batch) => {
      if (batch.sessions[0]?.id === a.id) {
        toA++;
        return { ok: false, status: 500, error: "boom" };
      }
      return record(batch);
    };
    const pusher = pusherFor(tx, f.fiber);
    expect(await pusher.pushOnce()).toEqual({ sent: 3, failed: true });
    expect(toA).toBe(1); // stopped for this pass after its first failure
    expect(f.seqs(b.id)).toEqual([1, 2, 3]);
    expect(await sentSeq(tx, a.id)).toBeUndefined();
    expect((await tx.query("select 1 from push_state where session_id = $1 and set_aside_at is not null", [a.id])).rowCount).toBe(0);
  });
});

test("a network failure (no HTTP status) ends the pass at once", async () => {
  await inRollback(async (tx) => {
    const { a, b } = await twoInOrder(tx);
    const f = fake();
    const record = f.fiber.ingest;
    f.fiber.ingest = async (batch) => (batch.sessions[0]?.id === a.id ? down : record(batch));
    expect(await pusherFor(tx, f.fiber).pushOnce()).toEqual({ sent: 0, failed: true });
    expect(f.seqs(b.id)).toEqual([]);
  });
});

test("a session still finishing is not finalised; once finishing ends, the next pass sends the late name and finalises", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    await outbox.append(tx, s.id, turns(1, 3));
    await sessions.setStatus(tx, s.id, "stopped");
    await outbox.markSettled(tx, s.id);
    let finishing = true;
    const f = fake();
    const pusher = createPusher({ db: tx, fiber: f.fiber, boxId: "box", heartbeat: beat, isLive: (id) => id === s.id && finishing });
    await pusher.pushOnce();
    expect(f.seqs(s.id)).toEqual([1, 2, 3]);
    const final = async () => (await tx.query("select final_pushed_at from push_state where session_id = $1", [s.id])).rows[0]?.final_pushed_at;
    expect(await final()).toBeNull();
    // The naming run in flight lands a name after the last turn went out.
    const call = await calls.insert(tx, s.id, {
      step: "name", promptVersion: "v1", model: "haiku", windowT0: 0, windowT1: 180, attempt: 1, input: "x", output: "{}",
      parsed: {}, inputTokens: 1, outputTokens: 1, costUsd: 0, latencyMs: 1, error: null,
    });
    await speakers.setName(tx, s.id, "S1", { name: "Ada", role: null, confidence: 0.9, quote: "I am Ada", callId: call.id });
    finishing = false;
    await pusher.pushOnce();
    const last = f.batches.filter((b) => b.sessions.some((x) => x.id === s.id)).at(-1)!;
    expect(last.speakers).toContainEqual(expect.objectContaining({ speaker_id: "S1", name: "Ada" }));
    expect(await final()).not.toBeNull();
  });
});

test("a voiceprint is pushed once, and again only after it has grown", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    await speakers.setVoices(tx, s.id, [{ speaker_id: "S1", n: 3, embedding: [0.5, 0.25] }]);
    const f = fake();
    const pusher = pusherFor(tx, f.fiber);
    await pusher.pushOnce();
    await pusher.pushOnce();
    await speakers.setVoices(tx, s.id, [{ speaker_id: "S1", n: 4, embedding: [0.5, 0.5] }]);
    await pusher.pushOnce();
    const sent = f.batches.filter((b) => b.sessions.some((x) => x.id === s.id)).map((b) => b.voices);
    expect(sent).toEqual([
      [{ session_id: s.id, speaker_id: "S1", n: 3, embedding: [0.5, 0.25] }],
      [],
      [{ session_id: s.id, speaker_id: "S1", n: 4, embedding: [0.5, 0.5] }],
    ]);
  });
});

test("the caption crop that named a speaker is pushed once, as base64 JPEG", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const frame = await captions.insertFrame(tx, s.id, { t: 1, ocrText: "JANE DOE", image: jpeg });
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    await speakers.setCaptionName(tx, s.id, "S1", { name: "Jane Doe", role: "Asset Manager, JP Morgan", share: 0.9, text: "JANE DOE", frameId: frame.id });
    const f = fake();
    const pusher = pusherFor(tx, f.fiber);
    await pusher.pushOnce();
    await pusher.pushOnce();
    const sent = f.batches.filter((b) => b.sessions.some((x) => x.id === s.id)).map((b) => b.captions);
    expect(sent).toEqual([[{ session_id: s.id, speaker_id: "S1", frame_id: frame.id, jpeg_b64: jpeg.toString("base64") }], []]);
  });
});


// Video runs: Fiber takes the first final status as the outcome, so it is sent only with the last turn.
const VIDEO_MEDIA = { title: "Fed chair interview", channel: "Bloomberg Television", channel_id: "UCx", description: "00:10 - Jay Powell, Fed", chapters: [{ t0: 10, title: "Jay Powell, Fed" }], tags: ["fed"], published_at: "2026-11-20T15:00:00+00:00", duration_s: 1800 };
const makeVideo = async (tx: Tx) => {
  const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", sourceFile: null, config: {}, sourceId: "youtube-links", kind: "video" });
  await sessions.markStarted(tx, s.id, { startedAt: "2026-12-10T10:00:00.000Z", models: { asr: "large-v3" } });
  await sessions.setMedia(tx, s.id, VIDEO_MEDIA);
  return s;
};
const sentFor = (f: ReturnType<typeof fake>, id: string) => f.batches.filter((b) => b.sessions.some((x) => x.id === id)).map((b) => ({ ...b.sessions[0]!, turns: b.turns.length }));
const finalAt = async (tx: Tx, id: string) => (await tx.query("select final_pushed_at from push_state where session_id = $1", [id])).rows[0]?.final_pushed_at ?? null;

test("a video run is pushed as running until the batch with its last turn, which says it is complete", async () => {
  await inRollback(async (tx) => {
    const s = await makeVideo(tx);
    const f = fake();
    const pusher = pusherFor(tx, f.fiber, 2);
    await pusher.pushOnce();
    expect(sentFor(f, s.id)).toMatchObject([{ kind: "video", status: "live", complete: false, error_kind: null, turns: 0, source_id: "youtube-links", video_id: "dQw4w9WgXcQ" }]);
    // What Fiber needs of the media, and not the chapters or tags.
    expect(sentFor(f, s.id)[0]!.media).toEqual({ title: "Fed chair interview", channel: "Bloomberg Television", channel_id: "UCx", description: "00:10 - Jay Powell, Fed", published_at: "2026-11-20T15:00:00+00:00", duration_s: 1800 });
    // The run ends with its speakers in, but its turns are not settled yet: still running, as far as Fiber is told.
    await sessions.markComplete(tx, s.id);
    await sessions.setStatus(tx, s.id, "stopped");
    f.batches.length = 0;
    await pusher.pushOnce();
    expect(sentFor(f, s.id)).toMatchObject([{ status: "live", complete: false, ended_at: null, turns: 0 }]);
    expect(await finalAt(tx, s.id)).toBeNull();
    await outbox.append(tx, s.id, turns(1, 5));
    await outbox.markSettled(tx, s.id);
    f.batches.length = 0;
    await pusher.pushOnce();
    expect(sentFor(f, s.id).map((b) => [b.status, b.complete, b.turns])).toEqual([["live", false, 2], ["live", false, 2], ["stopped", true, 1]]);
    expect(sentFor(f, s.id)[2]).toMatchObject({ error: null, error_kind: null });
    expect(sentFor(f, s.id)[2]!.ended_at).not.toBeNull();
    expect(await finalAt(tx, s.id)).not.toBeNull();
  });
});

test("a video run with exactly a batch of turns still gets its final word in a batch of its own", async () => {
  await inRollback(async (tx) => {
    const s = await makeVideo(tx);
    await sessions.markComplete(tx, s.id);
    await sessions.setStatus(tx, s.id, "stopped");
    await outbox.append(tx, s.id, turns(1, 2));
    await outbox.markSettled(tx, s.id);
    const f = fake();
    await pusherFor(tx, f.fiber, 2).pushOnce();
    expect(sentFor(f, s.id).map((b) => [b.status, b.complete, b.turns])).toEqual([["live", false, 2], ["stopped", true, 0]]);
    expect(await finalAt(tx, s.id)).not.toBeNull();
  });
});

test("a video run that ended without its speaker pass is pushed as an error of the right kind, with no turns", async () => {
  await inRollback(async (tx) => {
    const push = async (end: (id: string) => Promise<unknown>) => {
      const s = await makeVideo(tx);
      await end(s.id);
      await outbox.markSettled(tx, s.id);
      const f = fake();
      await pusherFor(tx, f.fiber).pushOnce();
      expect(await finalAt(tx, s.id)).not.toBeNull();
      const sent = sentFor(f, s.id);
      expect(sent).toHaveLength(1);
      return [sent[0]!.status, sent[0]!.complete, sent[0]!.error_kind, sent[0]!.error, sent[0]!.turns];
    };
    expect(await push((id) => sessions.setDegraded(tx, id, "speech went silent"))).toEqual(["error", false, "failed", "speech went silent", 0]);
    expect(await push((id) => sessions.setError(tx, id, "stopped by the plan", "stopped"))).toEqual(["error", false, "stopped", "stopped by the plan", 0]);
    // A stop with nothing recorded about why (an operator's): not a failed try.
    expect(await push((id) => sessions.setStatus(tx, id, "stopped"))).toEqual(["error", false, "stopped", "stopped before its speakers were separated", 0]);
    expect(await push((id) => sessions.setError(tx, id, "yt-dlp failed: HTTP Error 429: Too Many Requests", "blocked"))).toMatchObject({ 2: "blocked" });
    // The same wording with no kind recorded is still read as a refusal.
    expect(await push((id) => tx.query("update sessions set status = 'stopped', stopped_at = now(), error = 'ERROR: Sign in to confirm you’re not a bot' where id = $1", [id]))).toMatchObject({ 2: "blocked" });
    expect(await push((id) => sessions.setError(tx, id, "CUDA out of memory"))).toMatchObject({ 0: "error", 2: "failed" });
  });
});

test("a video run whose link dropped after its speaker pass is still a complete transcript", async () => {
  await inRollback(async (tx) => {
    const s = await makeVideo(tx);
    await sessions.markComplete(tx, s.id);
    await sessions.setDegraded(tx, s.id, "speech went silent");
    await outbox.append(tx, s.id, turns(1, 1));
    await outbox.markSettled(tx, s.id);
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    expect(sentFor(f, s.id).map((b) => [b.status, b.complete, b.error, b.error_kind, b.turns])).toEqual([["stopped", true, null, null, 1]]);
  });
});

test("a video run still finishing is not given its final word, even when settled", async () => {
  await inRollback(async (tx) => {
    const s = await makeVideo(tx);
    await sessions.markComplete(tx, s.id);
    await sessions.setStatus(tx, s.id, "stopped");
    await outbox.markSettled(tx, s.id);
    const f = fake();
    let finishing = true;
    const pusher = createPusher({ db: tx, fiber: f.fiber, boxId: "box", heartbeat: beat, isLive: () => finishing });
    await pusher.pushOnce();
    expect(sentFor(f, s.id).map((b) => b.status)).toEqual(["live"]);
    expect(await finalAt(tx, s.id)).toBeNull();
    finishing = false;
    await pusher.pushOnce();
    expect(sentFor(f, s.id).map((b) => [b.status, b.complete])).toEqual([["live", false], ["stopped", true]]);
  });
});

test("a live session's batch says nothing about kind, and reads as before", async () => {
  await inRollback(async (tx) => {
    const s = await make(tx);
    const f = fake();
    await pusherFor(tx, f.fiber).pushOnce();
    const sent = f.batches.flatMap((b) => b.sessions).find((x) => x.id === s.id)!;
    expect(Object.keys(sent).sort()).toEqual(["asr_model", "ended_at", "error", "id", "source_id", "started_at", "status", "video_id"]);
  });
});

test("a video run's thumbnail and its people are pushed once, and a thumbnail that names nobody is not pushed", async () => {
  await inRollback(async (tx) => {
    const s = await makeVideo(tx);
    const other = await makeVideo(tx);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const people = [{ name: "Ann Host", role: "Editor", handle: "@annhost", moderator: true, photo: { x0: 0.1, y0: 0.5, x1: 0.2, y1: 0.7 }, card: null }];
    const f = fake();
    const pusher = pusherFor(tx, f.fiber);
    await pusher.pushOnce();
    expect(sentFor(f, s.id)[0]!.thumbnail).toBeUndefined();
    await thumbnails.save(tx, s.id, { image: jpeg, people, callId: null });
    await thumbnails.save(tx, other.id, { image: jpeg, people: [], callId: null });
    f.batches.length = 0;
    await pusher.pushOnce();
    await pusher.pushOnce();
    expect(sentFor(f, s.id).map((b) => b.thumbnail)).toEqual([{ jpeg_b64: jpeg.toString("base64"), people }, undefined]);
    expect(sentFor(f, other.id).map((b) => b.thumbnail)).toEqual([undefined, undefined]);
  });
});


test("a video run's cards that print someone go once, on its last batch, with their pictures", async () => {
  await inRollback(async (tx) => {
    const s = await makeVideo(tx);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
    const people = [{ name: "Ray Dalio", role: "Founder & Mentor", handle: null, moderator: false, photo: { x0: 0.4, y0: 0.4, x1: 0.6, y1: 0.7 }, card: null }];
    const ray = await cards.insertFrame(tx, s.id, { t: 2, ocrText: "Ray Dalio", frame: jpeg });
    await cards.setPeople(tx, ray, people, null);
    const stage = await cards.insertFrame(tx, s.id, { t: 9, ocrText: "GLOBAL MARKETS", frame: jpeg });
    await cards.setPeople(tx, stage, [], null);
    await cards.insertFrame(tx, s.id, { t: 30, ocrText: "Unread Person", frame: jpeg });
    const f = fake();
    const pusher = pusherFor(tx, f.fiber, 2);
    await pusher.pushOnce();
    expect(sentFor(f, s.id).map((b) => b.cards)).toEqual([undefined]);
    await sessions.markComplete(tx, s.id);
    await sessions.setStatus(tx, s.id, "stopped");
    await outbox.append(tx, s.id, turns(1, 3));
    await outbox.markSettled(tx, s.id);
    f.batches.length = 0;
    await pusher.pushOnce();
    expect(sentFor(f, s.id).map((b) => [b.complete, b.cards])).toEqual([[false, undefined], [true, [{ t: 2, jpeg_b64: jpeg.toString("base64"), people }]]]);
  });
});
