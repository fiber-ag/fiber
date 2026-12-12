import { afterAll, expect, test } from "vitest";

import { closePool } from "../src/db";
import * as calls from "../src/repositories/calls";
import * as captions from "../src/repositories/captions";
import * as diarization from "../src/repositories/diarization";
import * as segments from "../src/repositories/segments";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

const URL = "https://www.youtube.com/watch?v=QB5BNdBFujE";
const newSession = (tx: Parameters<typeof sessions.create>[0]) => sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });

test("upsert creates a speaker, then widens its seen range and keeps talk time unless given", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    expect(await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 5, lastSeenT: 5 })).toEqual({
      speaker_id: "S1", first_seen_t: 5, last_seen_t: 5, talk_s: 0, merged_into: null,
      name: null, role: null, name_confidence: null, name_quote: null, name_call_id: null, name_source: null, name_frame_id: null, promo: false,
    });
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 8, lastSeenT: 20, talkS: 12.5 });
    const again = await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 3, lastSeenT: 10 });
    expect(again).toMatchObject({ first_seen_t: 3, last_seen_t: 20, talk_s: 12.5 });
  });
});

test("markMerged names the survivor, list orders by first seen, get answers null for unknown", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    await speakers.upsert(tx, s.id, { speakerId: "S2", firstSeenT: 9, lastSeenT: 9 });
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 1, lastSeenT: 1 });
    expect((await speakers.markMerged(tx, s.id, "S2", "S1"))?.merged_into).toBe("S1");
    expect((await speakers.list(tx, s.id)).map((x) => x.speaker_id)).toEqual(["S1", "S2"]);
    expect(await speakers.get(tx, s.id, "S9")).toBeNull();
    expect(await speakers.markMerged(tx, s.id, "S9", "S1")).toBeNull();
  });
});

test("insertWindow stores the window and its turns; windowsFor finds windows a speaker was matched in", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const m = (sid: string | null) => ({ local: "SPEAKER_00", speech_s: 5, speaker_id: sid, scores: {}, new: false });
    const w1 = await diarization.insertWindow(tx, s.id, { t0: 0, t1: 10, gpuMs: 100, matches: [m("S1")], turns: [{ t0: 1, t1: 4, speaker_id: "S1" }] });
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 20, gpuMs: 110, matches: [m("S2")], turns: [] });
    const w3 = await diarization.insertWindow(tx, s.id, { t0: 0, t1: 30, gpuMs: 120, matches: [m("S1"), m(null)], turns: [] });
    expect(w1).toMatchObject({ t0: 0, t1: 10, gpu_ms: 100 });
    expect((await diarization.windowsFor(tx, s.id, "S1")).map((w) => w.id)).toEqual([w3.id, w1.id]);
    const { rows } = await tx.query("select t0, t1, speaker_id from turns where window_id = $1", [w1.id]);
    expect(rows).toEqual([{ t0: 1, t1: 4, speaker_id: "S1" }]);
  });
});

test("overlapping finds segments crossing a range; updateWords replaces words", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const word = { w: "a", t0: 0, t1: 1, p: 1, speaker_id: null };
    for (const [t0, t1] of [[0, 5], [5, 10], [12, 15]] as const) await segments.insert(tx, s.id, { t0, t1, text: "a", words: [{ ...word, t0, t1 }] });
    const hits = await segments.overlapping(tx, s.id, 4, 12);
    expect(hits.map((x) => x.t0)).toEqual([0, 5]);
    const updated = await segments.updateWords(tx, hits[0]!.id, [{ ...word, speaker_id: "S1" }]);
    expect(updated.words[0]?.speaker_id).toBe("S1");
    await expect(segments.updateWords(tx, 987654321, [])).rejects.toThrow(/not found/);
  });
});

const nameCall = (tx: Parameters<typeof sessions.create>[0], sessionId: string) =>
  calls.insert(tx, sessionId, {
    step: "name", promptVersion: "v1", model: "haiku", windowT0: 0, windowT1: 180, attempt: 1, input: "## speakers", output: '{"proposals":[]}',
    parsed: { proposals: [] }, inputTokens: 10, outputTokens: 2, costUsd: 0.0005, latencyMs: 300, error: null,
  });

test("setName stores a name with its evidence, and a later upsert keeps it", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const call = await nameCall(tx, s.id);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    expect(await speakers.get(tx, s.id, "S1")).toMatchObject({ name: null, role: null, name_confidence: null, name_quote: null, name_call_id: null });

    const named = await speakers.setName(tx, s.id, "S1", { name: "Cathie Wood", role: "guest", confidence: 0.9, quote: "joining us is Cathie Wood", callId: call.id });
    expect(named).toMatchObject({ speaker_id: "S1", name: "Cathie Wood", role: "guest", name_confidence: 0.9, name_quote: "joining us is Cathie Wood", name_call_id: call.id });
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 20, talkS: 12 });
    expect((await speakers.get(tx, s.id, "S1"))?.name).toBe("Cathie Wood");
    expect(await speakers.setName(tx, s.id, "S99", { name: "Nobody", role: null, confidence: 0.9, quote: "x", callId: call.id })).toBeNull();
  });
});

test("setName refuses a speaker merged away, so the name cannot land on a label nobody reads", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const call = await nameCall(tx, s.id);
    for (const [id, t] of [["S1", 0], ["S2", 6]] as const) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: t, lastSeenT: t + 3 });
    await speakers.markMerged(tx, s.id, "S2", "S1");
    expect(await speakers.setName(tx, s.id, "S2", { name: "Cathie Wood", role: null, confidence: 0.9, quote: "I'm Cathie Wood", callId: call.id })).toBeNull();
    expect((await speakers.get(tx, s.id, "S2"))?.name).toBeNull();
  });
});

test("setName refuses a weaker or equal confidence than the name held and accepts a stronger one", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const call = await nameCall(tx, s.id);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    await speakers.setName(tx, s.id, "S1", { name: "Cathie Wood", role: "guest", confidence: 0.8, quote: "I'm Cathie Wood", callId: call.id });
    expect(await speakers.setName(tx, s.id, "S1", { name: "Tom Keene", role: null, confidence: 0.7, quote: "I'm Tom Keene", callId: call.id })).toBeNull();
    expect(await speakers.setName(tx, s.id, "S1", { name: "Tom Keene", role: null, confidence: 0.8, quote: "I'm Tom Keene", callId: call.id })).toBeNull();
    expect((await speakers.get(tx, s.id, "S1"))?.name).toBe("Cathie Wood");
    expect(await speakers.setName(tx, s.id, "S1", { name: "Cathie Wood", role: "CEO of Ark Invest", confidence: 0.95, quote: "Cathie Wood of Ark", callId: call.id }))
      .toMatchObject({ name: "Cathie Wood", role: "CEO of Ark Invest", name_confidence: 0.95 });
  });
});

test("inheritName gives the survivor the more confident name only", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const call = await nameCall(tx, s.id);
    for (const [id, t] of [["S1", 0], ["S2", 6], ["S3", 10]] as const) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: t, lastSeenT: t + 3 });
    await speakers.setName(tx, s.id, "S2", { name: "Cathie Wood", role: "guest", confidence: 0.9, quote: "I'm Cathie Wood", callId: call.id });

    expect(await speakers.inheritName(tx, s.id, "S2", "S1")).toMatchObject({
      speaker_id: "S1", name: "Cathie Wood", role: "guest", name_confidence: 0.9, name_quote: "I'm Cathie Wood", name_call_id: call.id,
    });

    await speakers.setName(tx, s.id, "S3", { name: "Tom Keene", role: "host", confidence: 0.75, quote: "I'm Tom Keene", callId: call.id });
    expect(await speakers.inheritName(tx, s.id, "S3", "S1")).toBeNull();
    expect((await speakers.get(tx, s.id, "S1"))?.name).toBe("Cathie Wood");
    expect(await speakers.inheritName(tx, s.id, "S1", "S99")).toBeNull();
  });
});

const frame = (tx: Parameters<typeof sessions.create>[0], sessionId: string, t: number) =>
  captions.insertFrame(tx, sessionId, { t, ocrText: "CATHIE WOOD ARK INVEST", image: Buffer.from([0xff, 0xd8, 0xff]) });

test("a caption name replaces a transcript name, a transcript name never replaces it, a weaker caption share is refused", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const call = await nameCall(tx, s.id);
    const f1 = await frame(tx, s.id, 10);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    await speakers.setName(tx, s.id, "S1", { name: "Kathy Wood", role: "guest", confidence: 0.9, quote: "joining us is Kathy", callId: call.id });

    expect(await speakers.setCaptionName(tx, s.id, "S1", { name: "Cathie Wood", role: "CEO, Ark Invest", share: 0.6, text: "CATHIE WOOD ARK INVEST", frameId: f1.id }))
      .toMatchObject({
        name: "Cathie Wood", role: "CEO, Ark Invest", name_confidence: 0.6, name_quote: "CATHIE WOOD ARK INVEST",
        name_call_id: null, name_source: "caption", name_frame_id: f1.id,
      });
    expect(await speakers.setName(tx, s.id, "S1", { name: "Tom Keene", role: null, confidence: 0.99, quote: "I'm Tom Keene", callId: call.id })).toBeNull();
    expect((await speakers.get(tx, s.id, "S1"))?.name).toBe("Cathie Wood");
    expect(await speakers.setCaptionName(tx, s.id, "S1", { name: "Tom Keene", role: null, share: 0.55, text: "TOM KEENE", frameId: f1.id })).toBeNull();
    expect(await speakers.get(tx, s.id, "S1")).toMatchObject({ name: "Cathie Wood", name_source: "caption" });
  });
});

test("inheritName moves a caption name onto a survivor holding a transcript name", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const call = await nameCall(tx, s.id);
    const f1 = await frame(tx, s.id, 10);
    for (const [id, t] of [["S1", 0], ["S2", 6]] as const) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: t, lastSeenT: t + 3 });
    await speakers.setName(tx, s.id, "S1", { name: "Kathy Wood", role: "guest", confidence: 0.95, quote: "joining us is Kathy", callId: call.id });
    await speakers.setCaptionName(tx, s.id, "S2", { name: "Cathie Wood", role: "CEO, Ark Invest", share: 0.7, text: "CATHIE WOOD ARK INVEST", frameId: f1.id });

    expect(await speakers.inheritName(tx, s.id, "S2", "S1")).toMatchObject({
      speaker_id: "S1", name: "Cathie Wood", name_confidence: 0.7, name_call_id: null, name_source: "caption", name_frame_id: f1.id,
    });
  });
});

test("setVoices stores each speaker's voiceprint; voices leaves out a speaker merged away or never heard long enough", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    for (const [id, t] of [["S1", 1], ["S2", 2], ["S3", 3]] as const) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: t, lastSeenT: t });
    await speakers.setVoices(tx, s.id, [{ speaker_id: "S1", n: 4, embedding: [0.5, -0.5] }, { speaker_id: "S2", n: 1, embedding: [1, 0] }]);
    await speakers.setVoices(tx, s.id, [{ speaker_id: "S1", n: 5, embedding: [0.25, -0.75] }]);
    await speakers.markMerged(tx, s.id, "S2", "S1");
    expect(await speakers.voices(tx, s.id)).toEqual([{ speaker_id: "S1", n: 5, embedding: [0.25, -0.75] }]);
  });
});

test("a caption with no title keeps the role held for the same name, and fillRole completes a caption name that has none", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const frameId = (await captions.insertFrame(tx, s.id, { t: 1, ocrText: "x", image: Buffer.from("jpeg") })).id;
    const call = await calls.insert(tx, s.id, {
      step: "name", promptVersion: "v1", model: "sonnet", windowT0: 0, windowT1: 10, attempt: 1, input: "x", output: null, parsed: null,
      inputTokens: null, outputTokens: null, costUsd: null, latencyMs: 1, error: null,
    });
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    await speakers.setName(tx, s.id, "S1", { name: "Jane Doe", role: "Asset Manager, JP Morgan", confidence: 0.9, quote: "Jane Doe of JP Morgan", callId: call.id });
    const named = await speakers.setCaptionName(tx, s.id, "S1", { name: "JANE DOE", role: null, share: 0.8, text: "JANE DOE", frameId });
    expect(named).toMatchObject({ name: "JANE DOE", role: "Asset Manager, JP Morgan", name_source: "caption" });

    await speakers.upsert(tx, s.id, { speakerId: "S2", firstSeenT: 6, lastSeenT: 9 });
    await speakers.setCaptionName(tx, s.id, "S2", { name: "Arif Husain", role: null, share: 0.9, text: "ARIF HUSAIN", frameId });
    expect(await speakers.fillRole(tx, s.id, "S2", "T. Rowe Price CIO")).toMatchObject({ name: "Arif Husain", role: "T. Rowe Price CIO" });
    expect(await speakers.fillRole(tx, s.id, "S2", "Another title")).toBeNull();
  });
});
