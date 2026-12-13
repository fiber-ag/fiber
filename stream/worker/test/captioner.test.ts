import { afterAll, expect, test } from "vitest";

import { fakeLlm } from "../src/agents/__fakes__/fake-llm";
import type { LlmClient } from "../src/agents/llm-client";
import { CaptionConfig, type LiveEvent } from "../src/contracts";
import { closePool, type Queryable } from "../src/db";
import { createCaptioner } from "../src/ingest/captioner";
import { createHub } from "../src/realtime/hub";
import * as captions from "../src/repositories/captions";
import * as diarization from "../src/repositories/diarization";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

const arif = JSON.stringify({ kind: "person", name: "Arif Husain", title: "T. Rowe Price CIO", text: "ARIF HUSAIN T. ROWE PRICE CIO" });
const frame = (t: number, ocr: string) => ({ type: "caption.frame" as const, t, ocr_text: ocr, jpeg_b64: Buffer.from("jpeg").toString("base64") });

test("a caption span becomes the dominant speaker's name once a later window has settled it", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    hub.subscribe(s.id, (e) => seen.push(e));
    await speakers.upsert(tx, s.id, { speakerId: "S3", firstSeenT: 5, lastSeenT: 40 });
    const llm = fakeLlm(arif);
    const captioner = createCaptioner({ db: tx, hub, sessionId: s.id, llm: llm.client, config: CaptionConfig.parse({}) });

    captioner.onFrame(frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"));
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 60, gpuMs: 1, matches: [], turns: [{ t0: 5, t1: 40, speaker_id: "S3" }] });
    captioner.onWindow();
    captioner.onFrame(frame(30, ""));
    // The span 10..30 ended before this window starts, so its labels are final.
    await diarization.insertWindow(tx, s.id, { t0: 40, t1: 100, gpuMs: 1, matches: [], turns: [] });
    captioner.onWindow();
    await captioner.finish();

    const s3 = await speakers.get(tx, s.id, "S3");
    expect(s3).toMatchObject({ name: "Arif Husain", role: "T. Rowe Price CIO", name_source: "caption", name_confidence: 1 });
    const spans = await captions.spansForSpeaker(tx, s.id, "S3");
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: "Arif Husain", t0: 10, t1: 18, speaker_id: "S3", status: "accepted", shares: { S3: 1 } });
    // One vision call for the crop with text, none for the empty one.
    expect(llm.requests).toHaveLength(1);
    expect(seen.map((e) => e.type)).toEqual(["call", "speaker"]);
  });
});

test("the same caption name seen again for its speaker is an accepted span, with nothing published", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    await speakers.upsert(tx, s.id, { speakerId: "S3", firstSeenT: 5, lastSeenT: 80 });
    const captioner = createCaptioner({ db: tx, hub, sessionId: s.id, llm: fakeLlm(arif).client, config: CaptionConfig.parse({}) });
    hub.subscribe(s.id, (e) => seen.push(e));
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 60, gpuMs: 1, matches: [], turns: [{ t0: 5, t1: 80, speaker_id: "S3" }] });
    captioner.onFrame(frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"));
    captioner.onFrame(frame(20, ""));
    captioner.onFrame(frame(30, "ARIF HUSAIN T.ROWE PRICE CIO"));
    captioner.onFrame(frame(40, ""));
    await captioner.finish();

    // Only the first span names S3; the second is the same name and publishes nothing.
    expect(seen.filter((e) => e.type === "speaker")).toHaveLength(1);
    const spans = await captions.spansForSpeaker(tx, s.id, "S3");
    expect(spans.map((x) => [x.t0, x.status, x.reason]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [10, "accepted", null],
      [30, "accepted", null],
    ]);
  });
});

test("a crop that fails to store while an earlier read is still running is logged, not an unhandled rejection", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const llm: LlmClient = {
      async complete(request) {
        await slow;
        return { text: arif, model: `fake/${request.model}`, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0, latencyMs: 1 };
      },
    };
    let frameInserts = 0;
    const db: Queryable = {
      query(text, values) {
        if (text.includes("insert into caption_frames") && ++frameInserts === 2) return Promise.reject(new Error("disk full"));
        return tx.query(text, values);
      },
    };
    const captioner = createCaptioner({ db, hub: createHub(100), sessionId: s.id, llm, config: CaptionConfig.parse({}) });

    captioner.onFrame(frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"));
    captioner.onFrame(frame(20, "JANE DOE ECONOMIST"));
    // Let the second store fail while the fold step still waits on the first read.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(frameInserts).toBe(2);
    release();
    await expect(captioner.finish()).resolves.toBeUndefined();
  });
});

test("the whole picture is kept for a crop that shows a person's name, and is the proof of the name", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    await speakers.upsert(tx, s.id, { speakerId: "S3", firstSeenT: 5, lastSeenT: 40 });
    const captioner = createCaptioner({ db: tx, hub: createHub(100), sessionId: s.id, llm: fakeLlm(arif).client, config: CaptionConfig.parse({}) });
    const whole = Buffer.from("the whole picture");
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 60, gpuMs: 1, matches: [], turns: [{ t0: 5, t1: 40, speaker_id: "S3" }] });
    captioner.onFrame({ ...frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"), frame_b64: whole.toString("base64") });
    captioner.onFrame({ ...frame(30, ""), frame_b64: whole.toString("base64") });
    await diarization.insertWindow(tx, s.id, { t0: 40, t1: 100, gpuMs: 1, matches: [], turns: [] });
    captioner.onWindow();
    await captioner.finish();

    const named = (await speakers.get(tx, s.id, "S3"))!;
    expect(named.name_frame_id).not.toBeNull();
    expect(await captions.proofImage(tx, s.id, named.name_frame_id!)).toEqual(whole);
    expect(await captions.frameImage(tx, s.id, named.name_frame_id!)).toEqual(Buffer.from("jpeg"));
    // The empty crop names nobody, so its whole picture is not kept.
    const { rows } = await tx.query<{ kept: boolean }>(`select frame is not null as kept from caption_frames where session_id = $1 order by t`, [s.id]);
    expect(rows.map((r) => r.kept)).toEqual([true, false]);
  });
});

const other = JSON.stringify({ kind: "other", name: null, title: null, text: "BRENT CRUDE" });
const readings = async (tx: Queryable, sessionId: string) =>
  (await tx.query<{ t: number; kind: string; name: string | null; called: boolean }>(
    `select f.t, r.kind, r.name, r.call_id is not null as called from caption_readings r join caption_frames f on f.id = r.frame_id where r.session_id = $1 order by f.t`, [sessionId])).rows;

test("a crop with too few letters to hold a name is not read, and text read often enough as no person is not read again", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    const llm = fakeLlm(other);
    const captioner = createCaptioner({ db: tx, hub: createHub(100), sessionId: s.id, llm: llm.client, config: CaptionConfig.parse({ caption_reuse_after: 2 }) });
    // Read one at a time, so each read knows what the ones before it found.
    const show = async (t: number, ocr: string) => {
      captioner.onFrame(frame(t, ocr));
      await captioner.finish();
    };
    await show(1, "85.08 5.10 5.66% LA");
    expect(llm.requests).toHaveLength(0);
    await show(2, "85.08 5.10 5.66% BRENT CRUDE");
    await show(3, "84.90 4.92 5.48% BRENT CRUDE");
    expect(llm.requests).toHaveLength(2);
    // Read twice as no person's caption: the third sighting, at yet another price, is not read.
    await show(4, "84.71 4.73 5.27% BRENT CRUDE");
    expect(llm.requests).toHaveLength(2);
    expect(await readings(tx, s.id)).toEqual([
      { t: 1, kind: "other", name: null, called: false },
      { t: 2, kind: "other", name: null, called: true },
      { t: 3, kind: "other", name: null, called: true },
      { t: 4, kind: "other", name: null, called: true },
    ]);
    // The reused reading points at the call it came from.
    const { rows } = await tx.query<{ n: string }>(`select count(distinct call_id) n from caption_readings where session_id = $1`, [s.id]);
    expect(Number(rows[0]?.n)).toBe(2);
  });
});

test("a caption read once as a person is that person's caption when its text shows again, without another call", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    await speakers.upsert(tx, s.id, { speakerId: "S3", firstSeenT: 5, lastSeenT: 80 });
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 60, gpuMs: 1, matches: [], turns: [{ t0: 5, t1: 80, speaker_id: "S3" }] });
    const llm = fakeLlm(arif);
    const captioner = createCaptioner({ db: tx, hub: createHub(100), sessionId: s.id, llm: llm.client, config: CaptionConfig.parse({}) });
    const whole = Buffer.from("the whole picture").toString("base64");
    captioner.onFrame(frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"));
    captioner.onFrame(frame(20, ""));
    await captioner.finish();
    captioner.onFrame({ ...frame(30, "7,106.64 ARIF HUSAIN T.ROWE PRICE CIO"), frame_b64: whole });
    captioner.onFrame(frame(40, ""));
    await captioner.finish();

    expect(llm.requests).toHaveLength(1);
    expect((await readings(tx, s.id)).filter((r) => r.kind === "person")).toEqual([
      { t: 10, kind: "person", name: "Arif Husain", called: true },
      { t: 30, kind: "person", name: "Arif Husain", called: true },
    ]);
    expect((await captions.spansForSpeaker(tx, s.id, "S3")).map((x) => [x.t0, x.status]).sort()).toEqual([[10, "accepted"], [30, "accepted"]]);
    // The reused person reading keeps its whole picture, as a read one does.
    const kept = await tx.query<{ t: number }>(`select t from caption_frames where session_id = $1 and frame is not null`, [s.id]);
    expect(kept.rows.map((r) => r.t)).toEqual([30]);
  });
});

test("while model calls are paused a crop is left unread, with no failed call stored", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    const llm = fakeLlm(arif);
    const captioner = createCaptioner({ db: tx, hub: createHub(100), sessionId: s.id, llm: { ...llm.client, paused: () => true }, config: CaptionConfig.parse({}) });
    captioner.onFrame(frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"));
    await captioner.finish();
    expect(llm.requests).toHaveLength(0);
    expect(await readings(tx, s.id)).toEqual([]);
  });
});

test("a video run reads no caption while it is read, and at the end only those shown over a speaker still without a name", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {}, kind: "video" });
    const llm = fakeLlm((request) => (request.user.includes("JANE DOE") ? JSON.stringify({ kind: "person", name: "Jane Doe", title: "Economist", text: "JANE DOE ECONOMIST" }) : arif));
    const captioner = createCaptioner({ db: tx, hub: createHub(100), sessionId: s.id, llm: llm.client, config: CaptionConfig.parse({}), deferred: true });
    const whole = Buffer.from("the whole picture").toString("base64");
    captioner.onFrame({ ...frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"), frame_b64: whole });
    captioner.onFrame({ ...frame(30, "S&P 500 7,106.64"), frame_b64: whole });
    captioner.onFrame({ ...frame(100, "JANE DOE ECONOMIST"), frame_b64: whole });
    captioner.onFrame({ ...frame(130, "MARKETS WRAP TONIGHT"), frame_b64: whole });
    captioner.onWindow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(llm.requests).toHaveLength(0);

    // The whole-file pass: S1 speaks under the first caption and S2 under the second. The run's naming named S1.
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 5, lastSeenT: 40 });
    await speakers.upsert(tx, s.id, { speakerId: "S2", firstSeenT: 95, lastSeenT: 125 });
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 200, gpuMs: 1, matches: [], turns: [{ t0: 5, t1: 40, speaker_id: "S1" }, { t0: 95, t1: 125, speaker_id: "S2" }] });
    const call = await tx.query<{ id: string }>(
      `insert into llm_calls (session_id, step, prompt_version, model, window_t0, window_t1, input, latency_ms) values ($1, 'name-video', 'v2', 'sonnet', 0, 200, 'x', 1) returning id`, [s.id]);
    await speakers.setName(tx, s.id, "S1", { name: "Arif Husain", role: null, confidence: 0.95, quote: "I'm Arif Husain", callId: Number(call.rows[0]!.id) });
    await captioner.finish();

    // Only the crop on screen while S2 talks is read; the one over S1, who has a name, is not.
    expect(llm.requests).toHaveLength(1);
    expect(await speakers.get(tx, s.id, "S2")).toMatchObject({ name: "Jane Doe", name_source: "caption" });
    expect((await speakers.get(tx, s.id, "S1"))?.name_source).not.toBe("caption");
    // Whole pictures were kept for the crops that could hold a name; only the person caption's is left.
    const kept = await tx.query<{ t: number }>(`select t from caption_frames where session_id = $1 and frame is not null`, [s.id]);
    expect(kept.rows.map((r) => r.t)).toEqual([100]);
  });
});

test("a video run whose speakers all have names makes no vision call", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {}, kind: "video" });
    const llm = fakeLlm(arif);
    const captioner = createCaptioner({ db: tx, hub: createHub(100), sessionId: s.id, llm: llm.client, config: CaptionConfig.parse({}), deferred: true });
    captioner.onFrame(frame(10, "ARIF HUSAIN T.ROWE PRICE CIO"));
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 5, lastSeenT: 40 });
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 200, gpuMs: 1, matches: [], turns: [{ t0: 5, t1: 40, speaker_id: "S1" }] });
    const call = await tx.query<{ id: string }>(
      `insert into llm_calls (session_id, step, prompt_version, model, window_t0, window_t1, input, latency_ms) values ($1, 'name-video', 'v2', 'sonnet', 0, 200, 'x', 1) returning id`, [s.id]);
    await speakers.setName(tx, s.id, "S1", { name: "Arif Husain", role: null, confidence: 0.95, quote: "I'm Arif Husain", callId: Number(call.rows[0]!.id) });
    await captioner.finish();
    expect(llm.requests).toHaveLength(0);
    expect(await readings(tx, s.id)).toEqual([]);
  });
});
