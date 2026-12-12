import request from "supertest";
import { afterAll, expect, test } from "vitest";

import { createApp } from "../src/app";
import { closePool } from "../src/db";
import type { SessionRunner } from "../src/ingest/session-runner";
import { createHub } from "../src/realtime/hub";
import type { Pusher } from "../src/push/pusher";
import type { Scheduler } from "../src/schedule/scheduler";
import * as outbox from "../src/repositories/outbox";
import * as sessions from "../src/repositories/sessions";
import { inRollback } from "./db";

const auth = { authorization: "Bearer test-key" };
const URL = "https://www.youtube.com/watch?v=QB5BNdBFujE";

type Tx = Parameters<typeof sessions.create>[0];
const hub = createHub(10);
const planAt = new Date("2026-12-10T10:00:00.000Z");
const lastOk = new Date("2026-12-10T10:00:05.000Z");
const scheduler: Scheduler = {
  tick: async () => null, start: () => undefined, stop: async () => undefined,
  state: () => ({ slots: 2, waiting: ["w1"], planAt, backoff: [{ sourceId: "flaky", nextAttemptAt: new Date("2026-12-10T10:05:00.000Z") }], refused: [], queued: ["vq1"], videosRefused: null }),
};
const pusher: Pusher = { pushOnce: async () => ({ sent: 0, failed: false }), start: () => undefined, stop: async () => undefined, lastOkAt: () => lastOk };

afterAll(closePool);

/** Each test runs on one rolled-back transaction, so no session it makes is left for the pusher tests to find. */
async function withApp<T>(fn: (c: { tx: Tx; plain: ReturnType<typeof createApp>; started: string[]; app: (live: string[]) => ReturnType<typeof createApp> }) => Promise<T>): Promise<T> {
  return inRollback(async (tx) => {
    const started: string[] = [];
    const runner = (live: string[]): SessionRunner => ({
      async start(id) {
        started.push(id);
        return (await sessions.get(tx, id))!;
      },
      stop: async (id) => sessions.setStatus(tx, id, "stopped"),
      live: () => live,
      finishing: () => false,
    });
    return fn({
      tx, started,
      plain: createApp({ db: tx, hub, runner: runner([]) }),
      app: (live) => createApp({ db: tx, hub, runner: runner(live), scheduler, pusher, attached: true }),
    });
  });
}

test("GET /box needs the bearer", () =>
  withApp(async ({ plain }) => {
    expect((await request(plain).get("/box")).status).toBe(401);
    expect((await request(plain).get("/box").set("authorization", "Bearer wrong")).status).toBe(401);
  }));

test("GET /box unattached: empty running and waiting, attached false", () =>
  withApp(async ({ plain }) => {
    const res = await request(plain).get("/box").set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ slots: 0, max_slots: 5, running: [], waiting: [], backoff: [], last_push_ok_at: null, plan_at: null, attached: false });
    expect(Array.isArray(res.body.outbox)).toBe(true);
    expect(Array.isArray(res.body.set_aside)).toBe(true);
  }));

test("GET /box attached: scheduler state, outbox depths and set-aside sessions", () =>
  withApp(async ({ tx, app }) => {
    const a = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {}, sourceId: "box-a", priority: 2 });
    const b = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {}, sourceId: "box-b" });
    await sessions.markStarted(tx, a.id, { startedAt: "2026-12-10T10:00:00.000Z", models: {} });
    await outbox.append(tx, a.id, [1, 2].map((i) => ({ t0: i, t1: i + 1, speaker_id: "S1", text: "t", end: { segmentId: 1, word: i } })));
    await outbox.setAside(tx, b.id, "unknown source");
    const res = await request(app([a.id])).get("/box").set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ slots: 2, max_slots: 5, waiting: ["w1"], queued: ["vq1"], plan_at: planAt.toISOString(), last_push_ok_at: lastOk.toISOString(), attached: true });
    expect(res.body.running).toEqual([{ session_id: a.id, source_id: "box-a", priority: 2, status: "live", kind: "live", video_id: "QB5BNdBFujE" }]);
    expect(res.body.backoff).toEqual([{ source_id: "flaky", next_attempt_at: "2026-12-10T10:05:00.000Z" }]);
    expect(res.body.outbox).toContainEqual({ session_id: a.id, depth: 2 });
    expect(res.body.set_aside).toContainEqual({ session_id: b.id, reason: "unknown source", at: expect.any(String) });
  }));

test("POST /sessions with source_id stores it with priority 100", () =>
  withApp(async ({ tx, plain, started }) => {
    const res = await request(plain).post("/sessions").set(auth).send({ url: URL, source_id: "fed-live" });
    expect(res.status).toBe(201);
    const row = (await sessions.get(tx, res.body.id))!;
    expect(row).toMatchObject({ source_id: "fed-live", priority: 100 });
    expect(row.config).toEqual({ live_edge: true, extract: false });
    expect(started).toContain(res.body.id);
  }));

test("POST /sessions without source_id keeps both null and the caller's config as sent", () =>
  withApp(async ({ tx, plain }) => {
    const plainRes = await request(plain).post("/sessions").set(auth).send({ url: URL });
    expect(await sessions.get(tx, plainRes.body.id)).toMatchObject({ source_id: null, priority: null, config: {} });
    const fromStart = await request(plain).post("/sessions").set(auth).send({ url: URL, config: { live_edge: false, extract: true } });
    expect((await sessions.get(tx, fromStart.body.id))!.config).toEqual({ live_edge: false, extract: true });
  }));

test("POST /sessions with source_id forces live_edge true and extract false whatever the caller sent", () =>
  withApp(async ({ tx, plain }) => {
    const res = await request(plain).post("/sessions").set(auth).send({ url: URL, source_id: "s", config: { live_edge: false, extract: true, diarize: true } });
    expect(res.status).toBe(201);
    expect((await sessions.get(tx, res.body.id))!.config).toEqual({ live_edge: true, extract: false, diarize: true });
  }));
