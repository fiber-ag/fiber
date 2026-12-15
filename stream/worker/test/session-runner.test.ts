import { afterAll, expect, test } from "vitest";

import type { LiveEvent, SpeechEvent } from "../src/contracts";
import { closePool } from "../src/db";
import { fakeSpeech } from "../src/ingest/__fakes__/fake-speech";
import type { Loop } from "../src/ingest/loop";
import type { Extractor, ExtractorFactory } from "../src/ingest/extractor";
import { createLoop } from "../src/ingest/loop";
import { createSessionRunner } from "../src/ingest/session-runner";
import { TerminalError } from "../src/lib/errors";
import { createHub } from "../src/realtime/hub";
import * as callsRepo from "../src/repositories/calls";
import * as cardsRepo from "../src/repositories/cards";
import * as events from "../src/repositories/events";
import * as segments from "../src/repositories/segments";
import * as sessions from "../src/repositories/sessions";
import * as speakersRepo from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

const URL = "https://www.youtube.com/watch?v=QB5BNdBFujE";

const started: SpeechEvent = {
  type: "session.started",
  session_id: "x",
  started_at: "2026-09-23T10:00:00.000Z",
  source: { url: URL },
  models: { asr: "large-v3" },
  config: {},
};
const segment: SpeechEvent = { type: "asr.segment", t0: 0, t1: 1.2, text: "hello", words: [{ w: "hello", t0: 0, t1: 1.2, p: 0.9 }] };
const health: SpeechEvent = { type: "health", t: 1.2, lag_s: 3, gpu_ms_asr: 500, gpu_ms_diar: 0, buffer_s: 0.5 };

test("a live session stores every event, the segment, and publishes in order", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const speech = fakeSpeech([started, segment, health, { type: "session.ended", reason: "source_ended", message: "" }]);
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: { speed: 2 } });
    hub.subscribe(created.id, (e) => seen.push(e));

    await runner.start(created.id);
    await speech.done;

    expect(speech.starts[0]).toEqual({ session_id: created.id, url: URL, file: undefined, speed: 2, config: { speed: 2 } });
    expect(seen.map((e) => e.type)).toEqual(["session", "segment", "health", "session"]);
    expect((await events.list(tx, created.id)).map((e) => e.type)).toEqual(["session.started", "asr.segment", "health", "session.ended"]);
    const stored = await segments.list(tx, created.id, {});
    expect(stored[0]?.text).toBe("hello");
    expect(stored[0]?.words[0]?.speaker_id).toBeNull();
    const final = await sessions.get(tx, created.id);
    expect(final?.status).toBe("stopped");
    expect(final?.models).toEqual({ asr: "large-v3" });
    expect(hub.latest(created.id, "health")?.data).toMatchObject({ t: 1.2, lag_s: 3 });
    expect(runner.live()).toEqual([]);
  });
});

test("a session that speech ends with an error is stopped and keeps the message", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started, { type: "session.ended", reason: "error", message: "yt-dlp failed" }]);
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });

    await runner.start(created.id);
    await speech.done;

    const final = await sessions.get(tx, created.id);
    expect(final?.status).toBe("stopped");
    expect(final?.error).toBe("yt-dlp failed");
    expect(final?.stopped_at).not.toBeNull();
  });
});

test("marks the session degraded when speech closes unexpectedly", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    expect((await sessions.get(tx, created.id))?.status).toBe("live");
    expect(runner.live()).toEqual([created.id]);

    await speech.drop("socket reset");
    expect((await sessions.get(tx, created.id))?.status).toBe("degraded");
    expect(runner.live()).toEqual([]);
  });
});

test("stop closes the link and the session ends stopped, not degraded", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    const stopped = await runner.stop(created.id);
    expect(stopped.status).toBe("stopped");
    await speech.closed;
    expect((await sessions.get(tx, created.id))?.status).toBe("stopped");
  });
});

test("start fails loudly and marks degraded when speech is unreachable", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const runner = createSessionRunner({
      db: tx,
      hub,
      connect: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await expect(runner.start(created.id)).rejects.toThrow(/ECONNREFUSED/);
    expect((await sessions.get(tx, created.id))?.status).toBe("degraded");
  });
});

test("start of an unknown session is a terminal error", async () => {
  await inRollback(async (tx) => {
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: fakeSpeech([]).connector });
    await expect(runner.start("00000000-0000-0000-0000-000000000000")).rejects.toThrow(/not found/);
  });
});

test("numbering resumes after the last stored event", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await events.append(tx, created.id, 1, "health", { t: 1 });
    await events.append(tx, created.id, 2, "health", { t: 2 });

    await runner.start(created.id);
    await speech.done;

    const stored = await events.list(tx, created.id);
    expect(stored.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(stored[2]?.type).toBe("session.started");
  });
});

test("events after stop are ignored", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    await runner.stop(created.id);

    await speech.emit(segment);
    await speech.emit(started);

    expect((await sessions.get(tx, created.id))?.status).toBe("stopped");
    expect(await segments.list(tx, created.id, {})).toEqual([]);
    expect((await events.list(tx, created.id)).map((e) => e.type)).toEqual(["session.started"]);
  });
});

test("concurrent starts share one link", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });

    const first = runner.start(created.id);
    const second = runner.start(created.id);
    await Promise.all([first, second]);
    await speech.done;

    expect(speech.starts).toHaveLength(1);
    expect(runner.live()).toEqual([created.id]);
  });
});

const words = (...ws: [string, number, number][]) => ws.map(([w, t0, t1]) => ({ w, t0, t1, p: 0.9 }));
const diar = (t0: number, t1: number, turns: [number, number, string][], matches: string[] = []): SpeechEvent => ({
  type: "diar.turns",
  window: { t0, t1 },
  turns: turns.map(([a, b, speaker_id]) => ({ t0: a, t1: b, speaker_id })),
  matches: matches.map((id) => ({ local: `L${id}`, speech_s: 5, speaker_id: id, scores: {}, new: false })),
  gpu_ms: 1500,
});

test("a window that arrives after a segment re-assigns it and publishes segment.updated", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const speech = fakeSpeech([
      started,
      { type: "asr.segment", t0: 1, t1: 3, text: "hello there", words: words(["hello", 1, 2], ["there", 2, 3]) },
      { type: "speaker.new", speaker_id: "S1", first_seen_t: 0.5 },
      diar(0, 10, [[0.5, 2, "S1"]], ["S1"]),
    ], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    hub.subscribe(created.id, (e) => seen.push(e));
    await runner.start(created.id);
    await speech.done;

    expect(seen.map((e) => e.type)).toEqual(["session", "segment", "speaker", "segment.updated", "speaker", "turns"]);
    const [stored] = await segments.list(tx, created.id, {});
    expect(stored?.words.map((w) => w.speaker_id)).toEqual(["S1", null]);
    expect(await speakersRepo.get(tx, created.id, "S1")).toMatchObject({ first_seen_t: 0.5, last_seen_t: 2, talk_s: 1.5 });
    const turnsEvent = seen.at(-1);
    expect(turnsEvent?.type === "turns" && turnsEvent.data.turns).toEqual([{ t0: 0.5, t1: 2, speaker_id: "S1" }]);
  });
});

test("a segment arriving after a window is labelled on insert", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([
      started,
      { type: "speaker.new", speaker_id: "S1", first_seen_t: 0 },
      diar(0, 10, [[0, 10, "S1"]], ["S1"]),
      { type: "asr.segment", t0: 4, t1: 5, text: "late", words: words(["late", 4, 5]) },
    ], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    const [stored] = await segments.list(tx, created.id, {});
    expect(stored?.words[0]?.speaker_id).toBe("S1");
  });
});

test("speaker.merged marks the row and later assignments use the survivor", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([
      started,
      { type: "speaker.new", speaker_id: "S1", first_seen_t: 0 },
      { type: "speaker.new", speaker_id: "S2", first_seen_t: 5 },
      diar(0, 10, [[0, 5, "S1"], [5, 10, "S2"]], ["S1", "S2"]),
      { type: "speaker.merged", speaker_id: "S2", into: "S1", score: 0.8 },
      { type: "asr.segment", t0: 6, t1: 7, text: "after", words: words(["after", 6, 7]) },
    ], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    expect((await speakersRepo.get(tx, created.id, "S2"))?.merged_into).toBe("S1");
    expect((await speakersRepo.get(tx, created.id, "S1"))?.talk_s).toBe(10);
    const [stored] = await segments.list(tx, created.id, {});
    expect(stored?.words[0]?.speaker_id).toBe("S1");
  });
});

function fakeExtractors() {
  const log: string[] = [];
  const configs: Record<string, unknown>[] = [];
  const factory: ExtractorFactory = ({ sessionId, config }) => {
    configs.push(config);
    const extractor: Extractor = {
      tick: async () => void log.push(`tick ${sessionId}`),
      flush: async () => void log.push(`flush ${sessionId}`),
      advance: (t) => void log.push(`advance ${sessionId} ${t}`),
      cancelQueued: () => void log.push(`cancel ${sessionId}`),
      stop: () => void log.push(`stop ${sessionId}`),
    };
    return extractor;
  };
  return { factory, log, configs };
}

test("the extractor comes up with the link, and stop drops its queue, flushes it once, then stops it", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const extractors = fakeExtractors();
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector, loops: [extractors.factory] });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: { extract_model: "haiku" } });
    await runner.start(created.id);
    await speech.done;
    expect(extractors.configs).toEqual([{ extract_model: "haiku" }]);
    expect(extractors.log).toEqual([]);
    await runner.stop(created.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(extractors.log).toEqual([`cancel ${created.id}`, `flush ${created.id}`, `stop ${created.id}`]);
  });
});

test("a session speech ends, or drops, flushes and stops the extractor too", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const ended = fakeSpeech([started, { type: "session.ended", reason: "source_ended", message: "" }]);
    const extractors = fakeExtractors();
    const runner = createSessionRunner({ db: tx, hub, connect: ended.connector, loops: [extractors.factory] });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await ended.done;
    await new Promise((resolve) => setImmediate(resolve));
    expect(extractors.log).toEqual([`flush ${created.id}`, `stop ${created.id}`]);
  });
});

test("a stored segment advances each loop to its end time", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started, segment], { closeAfter: false });
    const extractors = fakeExtractors();
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector, loops: [extractors.factory] });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    expect(extractors.log).toEqual([`advance ${created.id} 1.2`]);
  });
});

test("a stop with several runs queued makes only the one in flight and the final pass", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    // One segment far into the stream, as a max-speed replay delivers them: boundaries 30..180 all queue at once.
    const late: SpeechEvent = { type: "asr.segment", t0: 199, t1: 200, text: "late", words: [{ w: "late", t0: 199, t1: 200, p: 0.9 }] };
    const speech = fakeSpeech([started, late], { closeAfter: false });
    const runs: number[] = [];
    let finish: () => void = () => {};
    const factory = () =>
      createLoop(
        (upTo) => {
          runs.push(upTo);
          return upTo === 30 ? new Promise<void>((resolve) => (finish = resolve)) : Promise.resolve();
        },
        { intervalS: 30, finalRun: true },
      );
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector, loops: [factory] });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toEqual([30]);
    await runner.stop(created.id);
    finish();
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toEqual([30, Number.POSITIVE_INFINITY]);
  });
});

test("a factory that refuses the config fails the start before any socket opens", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({
      db: tx,
      hub,
      connect: speech.connector,
      loops: [
        () => {
          throw new TerminalError("no prompt extract/v99");
        },
      ],
    });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: { extract_prompt: "v99" } });
    await expect(runner.start(created.id)).rejects.toThrow(/v99/);
    expect(speech.starts).toHaveLength(0);
    expect((await sessions.get(tx, created.id))?.status).toBe("degraded");
  });
});

test("every loop comes up with the link, and a stop flushes and stops each", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const speech = fakeSpeech([started], { closeAfter: false });
    const first = fakeExtractors();
    const second = fakeExtractors();
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector, loops: [first.factory, () => null, second.factory] });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    await runner.stop(created.id);
    await new Promise((resolve) => setImmediate(resolve));
    for (const loop of [first, second]) expect(loop.log).toEqual([`cancel ${created.id}`, `flush ${created.id}`, `stop ${created.id}`]);
  });
});

test("a merge carries the absorbed speaker's name to the survivor and publishes it", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    hub.subscribe(created.id, (e) => seen.push(e));
    const call = await callsRepo.insert(tx, created.id, {
      step: "name", promptVersion: "v1", model: "haiku", windowT0: 0, windowT1: 10, attempt: 1, input: "x", output: null, parsed: null,
      inputTokens: null, outputTokens: null, costUsd: null, latencyMs: 1, error: null,
    });
    await speakersRepo.upsert(tx, created.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    await speakersRepo.upsert(tx, created.id, { speakerId: "S2", firstSeenT: 6, lastSeenT: 9 });
    await speakersRepo.setName(tx, created.id, "S2", { name: "Cathie Wood", role: null, confidence: 0.9, quote: "I'm Cathie Wood", callId: call.id });
    const speech = fakeSpeech([started, { type: "speaker.merged", speaker_id: "S2", into: "S1", score: 0.8 }]);
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    await runner.start(created.id);
    await speech.done;
    expect((await speakersRepo.get(tx, created.id, "S1"))?.name).toBe("Cathie Wood");
    const survivor = seen.flatMap((e) => (e.type === "speaker" && e.data.speaker_id === "S1" ? [e.data] : [])).at(-1);
    expect(survivor).toMatchObject({ name: "Cathie Wood" });
  });
});

const until = async (check: () => Promise<boolean> | boolean, ms = 2000): Promise<void> => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("condition not reached");
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("finishing is true while a loop's final run is in flight, false afterwards", async () => {
  await inRollback(async (tx) => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const slow: Loop = { advance: () => undefined, tick: async () => undefined, flush: () => gate, cancelQueued: () => undefined, stop: () => undefined };
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector, loops: [() => slow] });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    expect(runner.finishing(created.id)).toBe(false);
    await runner.stop(created.id);
    expect(runner.live()).toEqual([]);
    expect(runner.finishing(created.id)).toBe(true);
    open();
    await until(() => !runner.finishing(created.id));
  });
});

test("finishing stays true until the captioner's final pass has resolved", async () => {
  await inRollback(async (tx) => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let finishCalls = 0;
    const captioner = {
      onFrame: () => undefined,
      onWindow: () => undefined,
      finish: () => {
        finishCalls++;
        return gate;
      },
    };
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector, captioners: () => captioner });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    await runner.stop(created.id);
    expect(finishCalls).toBe(1);
    expect(runner.finishing(created.id)).toBe(true);
    await pause(20);
    expect(runner.finishing(created.id)).toBe(true);
    open();
    await until(() => !runner.finishing(created.id));
  });
});

test("a link that opens and sends nothing is closed and the session degraded", async () => {
  await inRollback(async (tx) => {
    const speech = fakeSpeech([], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector, firstEventTimeoutMs: 30, idleTimeoutMs: 10_000 });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    expect(runner.live()).toEqual([created.id]);
    await until(async () => (await sessions.get(tx, created.id))?.status === "degraded");
    expect(await sessions.get(tx, created.id)).toMatchObject({ status: "degraded", error: "speech sent nothing" });
    expect(runner.live()).toEqual([]);
    await speech.closed;
  });
});

test("a link that goes quiet after its first event is closed and degraded; steady events keep it open", async () => {
  await inRollback(async (tx) => {
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector, firstEventTimeoutMs: 10_000, idleTimeoutMs: 300 });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    for (let i = 0; i < 8; i++) {
      await pause(40);
      await speech.emit(health);
    }
    expect(runner.live()).toEqual([created.id]);
    expect((await sessions.get(tx, created.id))?.status).toBe("live");
    await until(async () => (await sessions.get(tx, created.id))?.status === "degraded");
    expect(await sessions.get(tx, created.id)).toMatchObject({ status: "degraded", error: "speech went silent" });
    expect(runner.live()).toEqual([]);
  });
});

test("releasing a session clears its watchdog", async () => {
  await inRollback(async (tx) => {
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector, firstEventTimeoutMs: 30, idleTimeoutMs: 30 });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    await runner.stop(created.id);
    await pause(150);
    expect(await sessions.get(tx, created.id)).toMatchObject({ status: "stopped", error: null });
  });
});

test("speaker.voices stores each voiceprint on its speaker and keeps the numbers out of the event log", async () => {
  await inRollback(async (tx) => {
    const speech = fakeSpeech([
      started,
      { type: "speaker.new", speaker_id: "S1", first_seen_t: 0 },
      { type: "speaker.voices", voices: [{ speaker_id: "S1", n: 3, embedding: [0.5, 0.25] }] },
    ]);
    const runner = createSessionRunner({ db: tx, hub: createHub(100), connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    await runner.start(created.id);
    await speech.done;
    expect(await speakersRepo.voices(tx, created.id)).toEqual([{ speaker_id: "S1", n: 3, embedding: [0.5, 0.25] }]);
    const logged = (await tx.query("select payload from events where session_id = $1 and type = 'speaker.voices'", [created.id])).rows[0]?.payload;
    expect(logged).toEqual({ type: "speaker.voices", voices: [{ speaker_id: "S1", n: 3 }] });
  });
});


// Video runs: a recording read from the top, with one speaker pass over the whole file at the end.
const MEDIA = { title: "Fed chair interview", channel: "Bloomberg Television", channel_id: "UCx", description: "00:10 - Jay Powell, Fed", chapters: [{ t0: 10, title: "Jay Powell, Fed" }], tags: ["fed"], published_at: "2026-11-20T15:00:00+00:00", duration_s: 1800 };
const wholeTurns: SpeechEvent = {
  type: "diar.turns", window: { t0: 0, t1: 1.2 }, turns: [{ t0: 0, t1: 1.2, speaker_id: "S1" }],
  matches: [{ local: "SPEAKER_00", speech_s: 1.2, speaker_id: "S1", scores: {}, new: true }], gpu_ms: 10,
};
const ended = (reason: "source_ended" | "error" | "stopped", message = ""): SpeechEvent => ({ type: "session.ended", reason, message });
const videoSession = (tx: Parameters<typeof sessions.create>[0]) => sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {}, sourceId: "youtube-links", kind: "video" });

test("a video run keeps the video's media, and is complete once its whole-file speaker pass is stored", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const speech = fakeSpeech([{ ...started, media: MEDIA }, segment, { type: "speaker.new", speaker_id: "S1", first_seen_t: 0 }], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await videoSession(tx);
    hub.subscribe(created.id, (e) => seen.push(e));
    await runner.start(created.id);
    await speech.done;
    const reading = (await sessions.get(tx, created.id))!;
    expect([reading.media, reading.complete, reading.status]).toEqual([MEDIA, false, "live"]);
    await speech.emit(wholeTurns);
    expect((await sessions.get(tx, created.id))!.complete).toBe(true);
    // The one pass re-labels the stored words, with one event for all of them.
    expect((await segments.list(tx, created.id, {}))[0]?.words[0]?.speaker_id).toBe("S1");
    expect(seen.filter((e) => e.type === "segment.updated")).toEqual([]);
    expect(seen.filter((e) => e.type === "segments.updated").map((e) => e.data)).toEqual([{ count: 1 }]);
    await speech.emit(ended("source_ended"));
    const final = (await sessions.get(tx, created.id))!;
    expect([final.status, final.error, final.error_kind, final.complete]).toEqual(["stopped", null, null, true]);
  });
});

test("a live session's speaker windows still publish each re-labelled segment", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const speech = fakeSpeech([started, segment, wholeTurns, ended("source_ended")]);
    const runner = createSessionRunner({ db: tx, hub, connect: speech.connector });
    const created = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });
    hub.subscribe(created.id, (e) => seen.push(e));
    await runner.start(created.id);
    await speech.done;
    expect(seen.filter((e) => e.type === "segment.updated")).toHaveLength(1);
    expect(seen.filter((e) => e.type === "segments.updated")).toEqual([]);
    const final = (await sessions.get(tx, created.id))!;
    expect([final.complete, final.media, final.error]).toEqual([false, null, null]);
  });
});

test("a video run that ends without its speaker pass is a failed try; one YouTube refused is marked blocked", async () => {
  await inRollback(async (tx) => {
    const run = async (events: SpeechEvent[]) => {
      const speech = fakeSpeech(events);
      const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector });
      const created = await videoSession(tx);
      await runner.start(created.id);
      await speech.done;
      const s = (await sessions.get(tx, created.id))!;
      return [s.status, s.error, s.error_kind, s.complete];
    };
    expect(await run([started, segment, ended("source_ended")])).toEqual(["stopped", "the run ended before its speakers were separated", "failed", false]);
    expect(await run([started, ended("error", "yt-dlp failed: ERROR: Sign in to confirm you’re not a bot")])).toEqual(["stopped", "yt-dlp failed: ERROR: Sign in to confirm you’re not a bot", "blocked", false]);
    expect(await run([started, ended("error", "the video is 5.0 hours long; a video run takes at most 4 hours")])).toMatchObject({ 2: "failed" });
  });
});

test("a video run's final passes go one after another: its naming, then captions for who is left, then the last loop settles", async () => {
  await inRollback(async (tx) => {
    const order: string[] = [];
    const slow = (name: string, ms: number) => async () => {
      order.push(name + " starts");
      await new Promise((r) => setTimeout(r, ms));
      order.push(name + " done");
    };
    const loop = (name: string, ms: number, kinds: (string | undefined)[]): import("../src/ingest/loop").LoopFactory => ({ kind }) => {
      kinds.push(kind);
      return { advance: () => undefined, tick: async () => undefined, flush: slow(name, ms), cancelQueued: () => undefined, stop: () => undefined };
    };
    const kinds: (string | undefined)[] = [];
    const captioner = { onFrame: () => undefined, onWindow: () => undefined, finish: slow("captions", 30) };
    const speech = fakeSpeech([started, wholeTurns, ended("source_ended")]);
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector, loops: [loop("names", 20, kinds), loop("settle", 1, kinds)], captioners: () => captioner });
    const created = await videoSession(tx);
    await runner.start(created.id);
    await speech.done;
    await until(() => !runner.finishing(created.id));
    expect(order).toEqual(["names starts", "names done", "captions starts", "captions done", "settle starts", "settle done"]);
    expect(kinds).toEqual(["video", "video"]);
  });
});

test("a video run waiting on its speaker pass is kept alive by the health events sent meanwhile", async () => {
  await inRollback(async (tx) => {
    const speech = fakeSpeech([started], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub: createHub(10), connect: speech.connector, firstEventTimeoutMs: 10_000, idleTimeoutMs: 120 });
    const created = await videoSession(tx);
    await runner.start(created.id);
    await speech.done;
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 60));
      await speech.emit({ type: "health", t: 1.2, lag_s: 0, gpu_ms_asr: 0, gpu_ms_diar: 0, buffer_s: 0, phase: i < 2 ? "waiting" : "diarizing", duration_s: 1800 });
    }
    expect(runner.live()).toEqual([created.id]);
    expect((await sessions.get(tx, created.id))!.status).toBe("live");
  });
});


test("a video run keeps each card frame's time, and its picture only when the text may print a name", async () => {
  await inRollback(async (tx) => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 7]).toString("base64");
    const speech = fakeSpeech([
      { ...started, media: MEDIA },
      { type: "card.frame", t: 0, ocr_text: "The Changing World Order Ray Dalio", frame_b64: jpeg },
      { type: "card.frame", t: 9, ocr_text: "2025 10:42", frame_b64: jpeg },
    ], { closeAfter: false });
    const runner = createSessionRunner({ db: tx, hub: createHub(100), connect: speech.connector });
    const created = await videoSession(tx);
    await runner.start(created.id);
    await speech.done;
    expect((await cardsRepo.list(tx, created.id)).map((f) => [f.t, f.ocrText, f.kept, f.people])).toEqual([
      [0, "The Changing World Order Ray Dalio", true, null], [9, "2025 10:42", false, null],
    ]);
    // The event log keeps the text, not the picture.
    const logged = (await tx.query("select payload from events where session_id = $1 and type = 'card.frame' order by seq", [created.id])).rows.map((r) => r.payload);
    expect(logged).toEqual([{ type: "card.frame", t: 0, ocr_text: "The Changing World Order Ray Dalio" }, { type: "card.frame", t: 9, ocr_text: "2025 10:42" }]);
  });
});
