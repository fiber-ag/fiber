import request from "supertest";
import { afterAll, expect, test } from "vitest";

import type { SpeechEvent } from "../src/contracts";
import { createApp } from "../src/app";
import { closePool, getPool } from "../src/db";
import { fakeSpeech } from "../src/ingest/__fakes__/fake-speech";
import { createSessionRunner } from "../src/ingest/session-runner";
import { createHub } from "../src/realtime/hub";
import type { Scheduler } from "../src/schedule/scheduler";

// A caller outside Fiber (yt-list) asks the box for a video run with POST /sessions and kind 'video'.
const URL = "https://www.youtube.com/watch?v=QB5BNdBFujE";
const auth = { authorization: "Bearer test-key" };

const started: SpeechEvent = {
  type: "session.started",
  session_id: "x",
  started_at: "2026-09-23T10:00:00.000Z",
  source: { url: URL },
  models: { asr: "large-v3" },
  config: {},
};

function schedulerWith(slots: number): Scheduler {
  return {
    tick: async () => null,
    start: () => undefined,
    stop: async () => undefined,
    state: () => ({ slots, waiting: [], planAt: null, backoff: [], refused: [], queued: [], videoBlockedUntil: null }),
  } as unknown as Scheduler;
}

function setup(slots: number | null) {
  const speech = fakeSpeech([started], { closeAfter: false });
  const runner = createSessionRunner({ db: getPool(), hub: createHub(3), connect: speech.connector });
  const app = createApp({ db: getPool(), hub: createHub(3), runner, scheduler: slots === null ? null : schedulerWith(slots) });
  return { speech, runner, app };
}

afterAll(async () => {
  await closePool();
});

test("a video run gets the plan's settings: whole-file speakers, no live edge, no extraction, captions off", async () => {
  const { speech, runner, app } = setup(5);
  const res = await request(app).post("/sessions").set(auth).send({ url: URL, kind: "video", config: { live_edge: true, diar_mode: "rolling" } });
  expect(res.status).toBe(201);
  expect(res.body.kind).toBe("video");
  expect(res.body.source_id).toBeNull();
  expect(res.body.config).toMatchObject({ live_edge: false, extract: false, diar_mode: "whole", captions: false, name: false });
  await speech.done;
  expect(speech.starts[0]?.config).toMatchObject({ diar_mode: "whole", live_edge: false });
  await runner.stop(res.body.id);
});

test("a video run reads captions when the caller asks for them", async () => {
  const { speech, runner, app } = setup(5);
  const res = await request(app).post("/sessions").set(auth).send({ url: URL, kind: "video", config: { captions: true } });
  expect(res.status).toBe(201);
  expect(res.body.config).toMatchObject({ captions: true, diar_mode: "whole" });
  await speech.done;
  await runner.stop(res.body.id);
});

test("a video run is refused while every slot is taken, and starts when unattached", async () => {
  const full = setup(0);
  const refused = await request(full.app).post("/sessions").set(auth).send({ url: URL, kind: "video" });
  expect(refused.status).toBe(409);
  expect(refused.headers["retry-after"]).toBe("60");
  expect(refused.body).toMatchObject({ retryable: true });

  const busy = setup(1);
  const first = await request(busy.app).post("/sessions").set(auth).send({ url: URL, kind: "video" });
  expect(first.status).toBe(201);
  await busy.speech.done;
  const second = await request(busy.app).post("/sessions").set(auth).send({ url: URL, kind: "video" });
  expect(second.status).toBe(409);
  await busy.runner.stop(first.body.id);

  const alone = setup(null);
  const ok = await request(alone.app).post("/sessions").set(auth).send({ url: URL, kind: "video" });
  expect(ok.status).toBe(201);
  await alone.speech.done;
  await alone.runner.stop(ok.body.id);
});

test("a video run on a source is refused: those come from Fiber's plan", async () => {
  const { app } = setup(5);
  const res = await request(app).post("/sessions").set(auth).send({ url: URL, kind: "video", source_id: "bloomberg" });
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/plan/);
});

test("GET /sessions/:id says whether the run's final steps are still going", async () => {
  const { speech, runner, app } = setup(5);
  const res = await request(app).post("/sessions").set(auth).send({ url: URL, kind: "video" });
  await speech.done;
  const during = await request(app).get(`/sessions/${res.body.id}`).set(auth);
  expect(during.status).toBe(200);
  expect(during.body.finishing).toBe(false);
  expect(during.body.session.status).toBe("live");
  await runner.stop(res.body.id);
  const after = await request(app).get(`/sessions/${res.body.id}`).set(auth);
  expect(after.body.session.status).toBe("stopped");
  expect(after.body.finishing).toBe(false);
});

test("a session without a kind is still a live session", async () => {
  const { speech, runner, app } = setup(5);
  const res = await request(app).post("/sessions").set(auth).send({ url: URL });
  expect(res.status).toBe(201);
  expect(res.body.kind).toBe("live");
  expect(res.body.config.diar_mode).toBeUndefined();
  await speech.done;
  await runner.stop(res.body.id);
});
