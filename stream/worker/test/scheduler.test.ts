import { afterAll, expect, test, vi } from "vitest";

import { closePool } from "../src/db";
import type { SessionRunner } from "../src/ingest/session-runner";
import type { FiberClient, Plan } from "../src/push/fiber-client";
import type { Probe } from "../src/schedule/probe";
import { speechProbe } from "../src/schedule/probe";
import { createScheduler } from "../src/schedule/scheduler";
import * as outbox from "../src/repositories/outbox";
import * as sessions from "../src/repositories/sessions";
import { inRollback } from "./db";

afterAll(closePool);

type Tx = Parameters<typeof sessions.create>[0];
const src = (id: string, priority = 1, enabled = true) => ({ id, url: "https://yt/" + id, priority, enabled });

function rig(tx: Tx, opts: { plans?: (Plan | Error)[]; maxSlots?: number; live?: Record<string, boolean>; blocked?: Record<string, boolean>; failStart?: boolean; probeDelayMs?: number; planGate?: Promise<void>; video?: Record<string, string>; freshVideo?: boolean } = {}) {
  const plans = opts.plans ?? [];
  let last: Plan | Error = plans[0] ?? { slots: 2, sources: [] };
  let planCalls = 0;
  const flags = { failStop: false };
  let inflight = 0;
  let maxInflight = 0;
  const live = new Set<string>();
  const started: string[] = [];
  const runner: SessionRunner = {
    async start(id) {
      if (opts.failStart) throw new Error("speech down");
      live.add(id);
      started.push(id);
      return (await sessions.get(tx, id))!;
    },
    async stop(id) {
      if (flags.failStop) throw new Error("stop failed");
      live.delete(id);
      return sessions.setStatus(tx, id, "stopped");
    },
    live: () => [...live],
    finishing: () => false,
  };
  const fiber: FiberClient = {
    async plan() {
      planCalls++;
      if (opts.planGate) await opts.planGate;
      if (plans.length) last = plans.shift()!;
      if (last instanceof Error) throw last;
      return last;
    },
    voices: async () => [],
    ingest: async () => ({ ok: true, turns: 0 }),
  };
  const probed: string[] = [];
  const probe: Probe = async (url) => {
    probed.push(url);
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    if (opts.probeDelayMs) await new Promise((r) => setTimeout(r, opts.probeDelayMs));
    inflight--;
    const id = url.split("/").pop()!;
    // `video` names a source's current video; `freshVideo` gives every probe a new one.
    const videoId = opts.video?.[id] ?? (opts.freshVideo ? "vid" + id + probed.length : "vid" + id);
    if (opts.blocked?.[id]) return { live: false, video_id: null, blocked: true };
    return opts.live?.[id] === false ? { live: false, video_id: null } : { live: true, video_id: videoId };
  };
  let clock = 1_000_000;
  const scheduler = createScheduler({ db: tx, runner, fiber, probe, maxSlots: opts.maxSlots ?? 3, now: () => clock });
  return { scheduler, runner, flags, maxInflight: () => maxInflight, calls: () => planCalls, live, started, probed, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

test("a live source gets one session, configured for the live edge", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 2, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    const s = (await sessions.get(tx, r.started[0]!))!;
    expect(s.config).toEqual({ live_edge: true, extract: false });
    expect(s.source_id).toBe("a");
    expect(s.priority).toBe(1);
    expect(s.source_url).toBe("https://www.youtube.com/watch?v=vida");
  });
});

test("box ceiling caps the plan's slots", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { maxSlots: 3, plans: [{ slots: 5, sources: [src("a", 1), src("b", 2), src("c", 3), src("d", 4)] }] });
    await r.scheduler.tick();
    expect(r.started).toHaveLength(3);
    expect(r.scheduler.state()).toMatchObject({ slots: 3, waiting: ["d"] });
  });
});

test("Fiber unreachable on a later tick: the first plan still applies", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { freshVideo: true, plans: [{ slots: 2, sources: [src("a", 1)] }, new Error("down")] });
    await r.scheduler.tick();
    r.advance(121_000);
    await r.scheduler.tick(); // still running past 120 s
    r.live.clear(); // the session ended; the source has a new video
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
  });
});

test("Fiber unreachable from the first tick: nothing starts", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [new Error("down")] });
    expect(await r.scheduler.tick()).toBeNull();
    expect(r.started).toEqual([]);
    expect(r.scheduler.state().planAt).toBeNull();
  });
});

test("an idle source is probed once per 5 minutes", async () => {
  await inRollback(async (tx) => {
    const live = { a: false };
    const r = rig(tx, { live, plans: [{ slots: 2, sources: [src("a", 1)] }] });
    for (let i = 0; i < 4; i++) {
      await r.scheduler.tick();
      r.advance(60_000);
    }
    expect(r.probed).toHaveLength(1);
    r.advance(61_000);
    await r.scheduler.tick();
    expect(r.probed).toHaveLength(2);
  });
});

test("a source with a running session is not probed", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 2, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      r.advance(10 * 60_000);
      await r.scheduler.tick();
    }
    expect(r.probed).toHaveLength(1);
    expect(r.started).toHaveLength(1);
  });
});

test("a lookup YouTube refuses is asked again after 5 minutes, doubling to 2 hours, until it is answered", async () => {
  await inRollback(async (tx) => {
    const blocked = { a: true };
    const r = rig(tx, { blocked, plans: [{ slots: 2, sources: [src("a", 1)] }] });
    const since = new Date(r.now());
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      await r.scheduler.tick();
      const [state] = r.scheduler.state().refused;
      expect(state).toMatchObject({ sourceId: "a", since });
      const wait = state!.nextAttemptAt.getTime() - r.now();
      waits.push(wait / 60_000);
      // Ticks before the wait is over ask nothing.
      r.advance(wait - 1000);
      await r.scheduler.tick();
      expect(r.probed).toHaveLength(i + 1);
      r.advance(1000);
    }
    expect(waits).toEqual([5, 10, 20, 40, 80, 120, 120]);
    expect(r.started).toEqual([]);
    blocked.a = false;
    await r.scheduler.tick();
    expect(r.scheduler.state().refused).toEqual([]);
    expect(r.started).toHaveLength(1);
  });
});

test("a session that ended is started again as a new session on the source's new video", async () => {
  await inRollback(async (tx) => {
    const video = { a: "vid-one" };
    const r = rig(tx, { video, plans: [{ slots: 2, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    r.advance(121_000);
    await r.scheduler.tick();
    r.live.clear();
    video.a = "vid-two";
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    expect(r.started[0]).not.toBe(r.started[1]);
  });
});

test("a hand-started session without a source holds a slot and is never stopped", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 2, sources: [src("a", 1), src("b", 2)] }] });
    const hand = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=hand", sourceFile: null, config: {} });
    await r.runner.start(hand.id);
    const d = await r.scheduler.tick();
    expect(d?.stop).toEqual([]);
    expect(r.live.has(hand.id)).toBe(true);
    // Two slots, one held by the hand-started session: only the better source starts.
    expect(r.started).toHaveLength(2);
    expect(r.scheduler.state().waiting).toEqual(["b"]);
  });
});

test("a source reported live without a video id is not started", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 1, sources: [src("a", 1)] }] });
    const noId = createScheduler({
      db: tx, runner: r.runner, maxSlots: 3,
      fiber: { plan: async () => ({ slots: 1, sources: [src("a", 1)] }), voices: async () => [], ingest: async () => ({ ok: true, turns: 0 }) },
      probe: async () => ({ live: true, video_id: null }),
    });
    await noId.tick();
    expect(r.started).toEqual([]);
  });
});

test("a failed start is marked stopped with its error and retried at most once per 60 s", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { failStart: true, plans: [{ slots: 1, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    const rows = (await tx.query("select status, error from sessions where source_id = 'a'")).rows;
    expect(rows).toEqual([{ status: "stopped", error: "speech down" }]);
    await r.scheduler.tick();
    expect((await tx.query("select 1 from sessions where source_id = 'a'")).rows).toHaveLength(1);
    r.advance(61_000);
    await r.scheduler.tick();
    expect((await tx.query("select 1 from sessions where source_id = 'a'")).rows).toHaveLength(2);
  });
});

test("start and stop schedule ticks and a stopped chain never ticks again", async () => {
  vi.useFakeTimers();
  let r: ReturnType<typeof rig> | undefined;
  try {
    // No sources: a tick is only a plan fetch, so no database work races the fake clock.
    r = rig({} as Tx, { plans: [{ slots: 1, sources: [] }] });
    r.scheduler.start(15_000);
    r.scheduler.start(15_000); // a second start is ignored
    await vi.advanceTimersByTimeAsync(1);
    expect(r.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(r.calls()).toBe(2);
    r.scheduler.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.calls()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    r?.scheduler.stop();
    vi.useRealTimers();
  }
});

test("speechProbe maps the socket url to /probe and treats failures as not live", async () => {
  const urls: string[] = [];
  const ok = speechProbe("ws://speech:9000/sessions", (async (u: URL) => {
    urls.push(String(u));
    return new Response(JSON.stringify({ live: true, video_id: "abc", title: "t" }), { status: 200 });
  }) as unknown as typeof fetch);
  expect(await ok("https://yt/x y")).toEqual({ live: true, video_id: "abc", blocked: false });
  expect(urls).toEqual(["http://speech:9000/probe?url=https%3A%2F%2Fyt%2Fx+y"]);
  const bad = speechProbe("ws://speech:9000/sessions", (async () => new Response("no", { status: 500 })) as unknown as typeof fetch);
  expect(await bad("u")).toEqual({ live: false, video_id: null });
  const boom = speechProbe("ws://speech:9000/sessions", (async () => { throw new Error("refused"); }) as unknown as typeof fetch);
  expect(await boom("u")).toEqual({ live: false, video_id: null });
  const refused = speechProbe("ws://speech:9000/sessions", (async () => new Response(JSON.stringify({ live: false, video_id: null, blocked: true }), { status: 200 })) as unknown as typeof fetch);
  expect(await refused("u")).toEqual({ live: false, video_id: null, blocked: true });
});

test("a higher-priority source going live stops the lowest and starts it, and the next tick changes nothing", async () => {
  await inRollback(async (tx) => {
    const live = { a: false };
    const r = rig(tx, { live, plans: [{ slots: 2, sources: [src("a", 1), src("b", 2), src("c", 3)] }] });
    await r.scheduler.tick();
    const sourceOf = async (id: string) => (await sessions.get(tx, id))!.source_id;
    expect(await Promise.all(r.started.map(sourceOf))).toEqual(["b", "c"]);
    live.a = true;
    r.advance(301_000);
    const d = await r.scheduler.tick();
    expect(d?.stop).toHaveLength(1);
    expect(d?.start.map((x) => x.id)).toEqual(["a"]);
    expect((await Promise.all(r.live.size ? [...r.live].map(sourceOf) : [])).sort()).toEqual(["a", "b"]);
    expect(r.started).toHaveLength(3);
    const again = await r.scheduler.tick();
    expect(again).toMatchObject({ start: [], stop: [] });
    expect(r.started).toHaveLength(3);
  });
});

test("when a stop fails nothing is started in that pass", async () => {
  await inRollback(async (tx) => {
    const live = { a: false };
    const r = rig(tx, { live, plans: [{ slots: 1, sources: [src("a", 1), src("b", 2)] }] });
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    live.a = true;
    r.advance(301_000);
    r.flags.failStop = true;
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    r.flags.failStop = false;
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
  });
});

test("the probes of one pass run concurrently", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { probeDelayMs: 20, plans: [{ slots: 3, sources: [src("a", 1), src("b", 2), src("c", 3)] }] });
    await r.scheduler.tick();
    expect(r.maxInflight()).toBe(3);
    expect(r.started).toHaveLength(3);
  });
});

test("stop resolves after the pass in flight, and that pass starts nothing once stopped", async () => {
  await inRollback(async (tx) => {
    let open!: () => void;
    const planGate = new Promise<void>((r) => (open = r));
    const r = rig(tx, { planGate, plans: [{ slots: 2, sources: [src("a", 1)] }] });
    const ticking = r.scheduler.tick();
    await new Promise((res) => setTimeout(res, 5));
    let stopped = false;
    const stopping = r.scheduler.stop().then(() => (stopped = true));
    await new Promise((res) => setTimeout(res, 5));
    expect(stopped).toBe(false);
    open();
    await ticking;
    await stopping;
    expect(stopped).toBe(true);
    expect(r.started).toEqual([]);
    await r.scheduler.stop(); // safe twice
  });
});

test("a pass stopped after its session row was created marks the row and starts nothing", async () => {
  await inRollback(async (tx) => {
    let sched: { stop(): Promise<void> } | undefined;
    const db = new Proxy(tx, {
      get: (target, prop, receiver) =>
        prop === "query"
          ? async (text: string, ...rest: unknown[]) => {
              const res = await (target.query as Function)(text, ...rest);
              if (typeof text === "string" && text.includes("insert into sessions")) void sched?.stop();
              return res;
            }
          : Reflect.get(target, prop, receiver),
    });
    const r = rig(db, { plans: [{ slots: 2, sources: [src("a", 1)] }] });
    sched = r.scheduler;
    await r.scheduler.tick();
    expect(r.started).toEqual([]);
    const rows = (await tx.query("select status, error from sessions where source_id = 'a'")).rows;
    expect(rows).toEqual([{ status: "stopped", error: "scheduler stopped" }]);
  });
});


const sourceOfSession = async (tx: Tx, id: string) => (await sessions.get(tx, id))!;

test("a session that ended is not restarted from a cached probe", async () => {
  await inRollback(async (tx) => {
    const live = { a: true };
    const r = rig(tx, { live, plans: [{ slots: 2, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    expect(r.probed).toHaveLength(1);
    // The broadcast ends cleanly: the session leaves the runner 15 s later, well inside the probe's 60 s window.
    await sessions.setStatus(tx, r.started[0]!, "stopped");
    r.live.clear();
    live.a = false;
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.probed).toHaveLength(2);
    expect(r.started).toHaveLength(1);
  });
});

test("the same video is not restarted within 10 minutes, a new video on the same source is", async () => {
  await inRollback(async (tx) => {
    const video = { a: "vid-one", b: "vid-bee" };
    const r = rig(tx, { video, plans: [{ slots: 2, sources: [src("a", 1), src("b", 2)] }] });
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    r.advance(200_000);
    await r.scheduler.tick(); // both survived 120 s: no back-off
    const [first, second] = r.started;
    const sourceOf = async (id: string) => (await sourceOfSession(tx, id)).source_id;
    const sessionA = (await sourceOf(first!)) === "a" ? first! : second!;
    const sessionB = sessionA === first ? second! : first!;
    // Both end cleanly (their broadcasts ended); YouTube still calls both videos live.
    await sessions.setStatus(tx, sessionA, "stopped");
    await sessions.setStatus(tx, sessionB, "stopped");
    r.live.delete(sessionA);
    r.live.delete(sessionB);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    r.advance(4 * 60_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    // Source b goes live on a new video: it starts at its next probe, a still waits.
    video.b = "vid-bee-2";
    r.advance(5.5 * 60_000); // 9.5 minutes after the end; past the probe window, so b is probed afresh
    await r.scheduler.tick();
    expect(r.started).toHaveLength(3);
    expect((await sourceOfSession(tx, r.started[2]!)).source_url).toBe("https://www.youtube.com/watch?v=vid-bee-2");
    // Ten minutes after it ended, the same video on a may start again.
    r.advance(30_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(4);
    expect((await sourceOfSession(tx, r.started[3]!)).source_id).toBe("a");
  });
});

test("a session that dies at once backs its source off: 60 s, doubling, reset by a long-lived session", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { freshVideo: true, plans: [{ slots: 2, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    // Dies at once: not restarted on the next tick, and the back-off is visible.
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    const first = r.scheduler.state().backoff;
    expect(first).toEqual([{ sourceId: "a", nextAttemptAt: new Date(1_000_000 + 15_000 + 60_000) }]);
    r.advance(30_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    r.advance(31_000); // 61 s after the end was seen
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    // Dies at once again: 120 s this time.
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    r.advance(61_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    r.advance(60_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(3);
    // This one lives past 120 s: the back-off resets, and its end is followed by an immediate restart.
    r.advance(121_000);
    await r.scheduler.tick();
    expect(r.scheduler.state().backoff).toEqual([]);
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(4);
  });
});

test("the back-off is capped at 30 minutes", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { freshVideo: true, plans: [{ slots: 1, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      r.live.clear(); // every session dies at once
      r.advance(1_000);
      await r.scheduler.tick();
      const next = r.scheduler.state().backoff[0]!.nextAttemptAt.getTime();
      waits.push(next - r.now());
      r.advance(next - r.now());
      await r.scheduler.tick();
    }
    expect(waits.map((ms) => ms / 60_000)).toEqual([1, 2, 4, 8, 16, 30, 30]);
    expect(r.started).toHaveLength(8);
  });
});

test("a long-lived session that ends in error is restarted on the next tick", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 1, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    r.advance(121_000);
    await r.scheduler.tick();
    // Speech restarted: the session ends with an error on the same, still live, video.
    await sessions.setError(tx, r.started[0]!, "speech closed the socket");
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    // A degraded end (the idle watchdog, a dropped socket) restarts the same way.
    r.advance(121_000);
    await r.scheduler.tick();
    await sessions.setDegraded(tx, r.started[1]!, "speech went silent");
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(3);
    expect((await sessions.get(tx, r.started[2]!))!.source_url).toBe("https://www.youtube.com/watch?v=vida");
  });
});

test("a session that ends cleanly holds the same video for 10 minutes", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 1, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    r.advance(121_000);
    await r.scheduler.tick();
    await sessions.setStatus(tx, r.started[0]!, "stopped");
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick(); // the end is seen here
    expect(r.started).toHaveLength(1);
    r.advance(9 * 60_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    r.advance(60_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
  });
});

test("a session that dies young in error is restarted after the 60 s back-off, not after 10 minutes", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 1, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    await sessions.setError(tx, r.started[0]!, "not live");
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    r.advance(61_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    expect((await sessions.get(tx, r.started[1]!))!.source_url).toBe("https://www.youtube.com/watch?v=vida");
  });
});

test("a held source gives its slot to a waiting source", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 1, sources: [src("a", 1), src("b", 2)] }] });
    await r.scheduler.tick();
    expect(r.scheduler.state().waiting).toEqual(["b"]);
    r.advance(121_000);
    await r.scheduler.tick();
    const sessionA = r.started[0]!;
    await sessions.setStatus(tx, sessionA, "stopped");
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    expect((await sessions.get(tx, r.started[1]!))!.source_id).toBe("b");
    expect(r.scheduler.state().waiting).toEqual([]);
  });
});

test("a backing-off source gives its slot to a waiting source", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 1, sources: [src("a", 1), src("b", 2)] }] });
    await r.scheduler.tick();
    await sessions.setError(tx, r.started[0]!, "boom");
    r.live.clear(); // dies young
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    expect((await sessions.get(tx, r.started[1]!))!.source_id).toBe("b");
  });
});


// Video runs: links queued in Fiber, started in the slots live streams leave.
const vid = (id: string, images = false) => ({ video_id: id, source_id: "youtube-links", url: "https://www.youtube.com/watch?v=" + id, images, requested_at: null });
const V1 = "aaaaaaaaaa1", V2 = "aaaaaaaaaa2", V3 = "aaaaaaaaaa3";
const sessionOf = async (tx: Tx, id: string) => (await sessions.get(tx, id))!;

test("a queued video is started as a video run, read from the top with one whole-file speaker pass", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { maxSlots: 5, plans: [{ slots: 5, sources: [src("a", 1)], videos: [vid(V1), vid(V2, true)] }] });
    const d = await r.scheduler.tick();
    expect(d?.startVideos.map((v) => v.video_id)).toEqual([V1, V2]);
    expect(r.started).toHaveLength(3);
    const [, one, two] = await Promise.all(r.started.map((id) => sessionOf(tx, id)));
    expect([one!.kind, one!.source_id, one!.source_url, one!.video_id, one!.priority]).toEqual(["video", "youtube-links", "https://www.youtube.com/watch?v=" + V1, V1, null]);
    expect(one!.config).toEqual({ live_edge: false, extract: false, diar_mode: "whole", captions: false, cards: false, name: false });
    // Reading the picture for name captions and cards is on only where the operator asked for it.
    expect(two!.config).toMatchObject({ captions: true, cards: true, diar_mode: "whole" });
    // The next pass starts nothing more, and probes no video.
    await r.scheduler.tick();
    expect(r.started).toHaveLength(3);
    expect(r.probed).toEqual(["https://yt/a"]);
    expect(r.scheduler.state().queued).toEqual([]);
  });
});

test("videos beyond the free slots wait in the queue, and one starts when a slot frees", async () => {
  await inRollback(async (tx) => {
    const plan = { slots: 2, sources: [], videos: [vid(V1), vid(V2), vid(V3)] };
    const r = rig(tx, { plans: [plan, plan, { ...plan, videos: [vid(V2), vid(V3)] }] });
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
    expect(r.scheduler.state().queued).toEqual([V3]);
    // The first finishes and Fiber takes it off the plan.
    r.advance(121_000);
    await r.scheduler.tick();
    await sessions.markComplete(tx, r.started[0]!);
    await sessions.setStatus(tx, r.started[0]!, "stopped");
    r.live.delete(r.started[0]!);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(3);
    expect((await sessionOf(tx, r.started[2]!)).video_id).toBe(V3);
  });
});

test("a video run that left the plan is stopped and marked as stopped, not failed", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 2, sources: [], videos: [vid(V1)] }, { slots: 2, sources: [], videos: [] }] });
    await r.scheduler.tick();
    const d = await r.scheduler.tick();
    expect(d?.stopVideos).toEqual(r.started);
    expect(r.live.size).toBe(0);
    const s = await sessionOf(tx, r.started[0]!);
    expect([s.status, s.error, s.error_kind]).toEqual(["stopped", "stopped by the plan", "stopped"]);
  });
});

test("a running video is never stopped for a stream that goes live", async () => {
  await inRollback(async (tx) => {
    const plan = { slots: 1, videos: [vid(V1)] };
    const r = rig(tx, { live: { a: true }, plans: [{ ...plan, sources: [] }, { ...plan, sources: [src("a", 1)] }] });
    await r.scheduler.tick();
    const d = await r.scheduler.tick();
    expect([d?.stopVideos, d?.start, d?.waiting]).toEqual([[], [], ["a"]]);
    expect(r.started).toHaveLength(1);
  });
});

test("a video run that dies young backs its video off for 60 s, and so does a start that throws", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 2, sources: [], videos: [vid(V1)] }] });
    await r.scheduler.tick();
    await sessions.setError(tx, r.started[0]!, "ffmpeg exited 1");
    await outbox.markFinal(tx, r.started[0]!);
    await tx.query("update push_state set final_pushed_at = now() - interval '5 minutes'");
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    expect(r.scheduler.state().queued).toEqual([V1]);
    r.advance(46_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);

    const failing = rig(tx, { failStart: true, plans: [{ slots: 2, sources: [], videos: [vid(V2)] }] });
    await failing.scheduler.tick();
    const rows = (await sessions.list(tx)).filter((s) => s.video_id === V2);
    // Nothing of the video was read, so this is not one of its three tries: an outage must not fail the whole queue.
    expect(rows.map((s) => [s.status, s.error, s.error_kind])).toEqual([["stopped", "speech down", "stopped"]]);
  });
});

test("a video run that ended is not started again until Fiber has its outcome", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 2, sources: [], videos: [vid(V1)] }] });
    await r.scheduler.tick();
    r.advance(121_000);
    await r.scheduler.tick();
    // Finished here, but the plan still lists it: Fiber has not been told yet.
    await sessions.markComplete(tx, r.started[0]!);
    await sessions.setStatus(tx, r.started[0]!, "stopped");
    r.live.clear();
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    // Told just now: the plan in hand may still be the old one.
    await outbox.markFinal(tx, r.started[0]!);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    // Told a while ago and still listed: Fiber wants it run again (a requeue).
    await tx.query("update push_state set final_pushed_at = now() - interval '2 minutes'");
    await r.scheduler.tick();
    expect(r.started).toHaveLength(2);
  });
});

test("while YouTube refuses one video's lookup, no other video starts for 5 minutes", async () => {
  await inRollback(async (tx) => {
    const r = rig(tx, { plans: [{ slots: 1, sources: [], videos: [vid(V1), vid(V2)] }] });
    await r.scheduler.tick();
    await sessions.setError(tx, r.started[0]!, "yt-dlp failed: ERROR: Sign in to confirm you’re not a bot", "blocked");
    r.live.clear();
    r.advance(15_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    expect(r.scheduler.state().videosRefused).not.toBeNull();
    r.advance(4 * 60_000);
    await r.scheduler.tick();
    expect(r.started).toHaveLength(1);
    r.advance(61_000);
    await r.scheduler.tick();
    // The refused one is still on its way to Fiber; the other gets the try.
    expect(r.started).toHaveLength(2);
    expect((await sessionOf(tx, r.started[1]!)).video_id).toBe(V2);
    expect(r.scheduler.state().videosRefused).toBeNull();
  });
});
