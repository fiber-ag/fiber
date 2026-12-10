import { afterAll, expect, test } from "vitest";

import { closePool } from "../src/db";
import * as captions from "../src/repositories/captions";
import * as diarization from "../src/repositories/diarization";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

const URL = "https://www.youtube.com/watch?v=QB5BNdBFujE";
const newSession = (tx: Parameters<typeof sessions.create>[0]) => sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {} });

test("spansForSpeaker finds a rejected span whose shares include the speaker though it has no dominant speaker", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    await speakers.upsert(tx, s.id, { speakerId: "S2", firstSeenT: 0, lastSeenT: 30 });
    const f = await captions.insertFrame(tx, s.id, { t: 12, ocrText: "CATHIE WOOD", image: Buffer.from([0xff, 0xd8]) });
    const span = await captions.insertSpan(tx, s.id, {
      name: "Cathie Wood", title: null, text: "CATHIE WOOD", t0: 12, t1: 20, firstFrameId: f.id,
      shares: { S2: 3.3, S4: 2.7 }, speakerId: null, status: "rejected", reason: "no dominant speaker: S2 0.55, S4 0.45",
    });
    expect(span).toMatchObject({ session_id: s.id, speaker_id: null, status: "rejected", shares: { S2: 3.3, S4: 2.7 }, first_frame_id: f.id });
    expect(await captions.spansForSpeaker(tx, s.id, "S2")).toEqual([span]);
    expect(await captions.spansForSpeaker(tx, s.id, "S9")).toEqual([]);
    expect(await captions.frameImage(tx, s.id, f.id)).toEqual(Buffer.from([0xff, 0xd8]));
  });
});

test("turnsInForce gives the later window's turns where two windows overlap, clipped to the range", async () => {
  await inRollback(async (tx) => {
    const s = await newSession(tx);
    const m = { local: "SPEAKER_00", speech_s: 5, speaker_id: "S1", scores: {}, new: false };
    await diarization.insertWindow(tx, s.id, { t0: 0, t1: 20, gpuMs: 1, matches: [m], turns: [{ t0: 0, t1: 20, speaker_id: "S1" }] });
    await diarization.insertWindow(tx, s.id, { t0: 10, t1: 30, gpuMs: 1, matches: [m], turns: [{ t0: 10, t1: 30, speaker_id: "S2" }] });
    expect(await diarization.turnsInForce(tx, s.id, 5, 25)).toEqual([
      { t0: 5, t1: 10, speaker_id: "S1" },
      { t0: 10, t1: 25, speaker_id: "S2" },
    ]);
    expect(await diarization.latestWindow(tx, s.id)).toEqual({ t0: 10, t1: 30 });
  });
});
