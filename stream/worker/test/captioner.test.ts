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
