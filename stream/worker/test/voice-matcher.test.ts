import { afterAll, expect, test } from "vitest";

import { closePool } from "../src/db";
import { bestMatch, createVoiceMatcher } from "../src/ingest/voice-matcher";
import type { KnownVoice } from "../src/push/fiber-client";
import { createHub } from "../src/realtime/hub";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

const lisa: KnownVoice = { name: "Lisa Abramowicz", role: "Bloomberg Surveillance co-host", embedding: [1, 0, 0], n: 200 };
const tom: KnownVoice = { name: "Tom Keene", role: null, embedding: [0, 1, 0], n: 90 };

test("bestMatch needs a clear best: over the threshold and well ahead of the next person", () => {
  expect(bestMatch([0.98, 0.1, 0], [lisa, tom])).toEqual({ name: "Lisa Abramowicz", role: "Bloomberg Surveillance co-host", similarity: 0.995 });
  expect(bestMatch([0.6, 0.6, 0.5], [lisa, tom])).toBeNull();
  // Two people who sound alike: neither is named.
  expect(bestMatch([1, 0.05, 0], [lisa, { ...tom, embedding: [1, 0.1, 0] }])).toBeNull();
  // Two voiceprints of one person are one candidate, not rivals.
  expect(bestMatch([1, 0.05, 0], [lisa, { ...lisa, embedding: [1, 0.1, 0] }])?.name).toBe("Lisa Abramowicz");
  // A voiceprint from another voice model cannot be compared.
  expect(bestMatch([1, 0], [lisa])).toBeNull();
  expect(bestMatch([1, 0, 0], [])).toBeNull();
});

test("a known voice names its speaker once heard long enough, over a transcript name and never over a caption", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    for (const id of ["S1", "S2", "S3"]) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: 0, lastSeenT: 5 });
    await tx.query(`update speakers set name = 'Lisa', name_confidence = 0.9, name_source = 'transcript' where session_id = $1 and speaker_id = 'S1'`, [s.id]);
    await tx.query(`update speakers set name = 'Cathie Wood', name_confidence = 0.6, name_source = 'caption' where session_id = $1 and speaker_id = 'S2'`, [s.id]);
    let loads = 0;
    const matcher = createVoiceMatcher({ db: tx, hub: createHub(10), sessionId: s.id, load: async () => (loads++, [lisa, tom]) });

    await matcher.onVoices([{ speaker_id: "S1", n: 2, embedding: [1, 0, 0] }]);
    expect((await speakers.get(tx, s.id, "S1"))?.name).toBe("Lisa");

    await matcher.onVoices([
      { speaker_id: "S1", n: 3, embedding: [1, 0, 0] },
      { speaker_id: "S2", n: 9, embedding: [0, 1, 0] },
      { speaker_id: "S3", n: 9, embedding: [0, 0, 1] },
    ]);
    expect(await speakers.get(tx, s.id, "S1")).toMatchObject({
      name: "Lisa Abramowicz", role: "Bloomberg Surveillance co-host", name_source: "voiceprint", name_confidence: 1, name_quote: "voice match 1.00 to Lisa Abramowicz",
    });
    expect(await speakers.get(tx, s.id, "S2")).toMatchObject({ name: "Cathie Wood", name_source: "caption" });
    expect((await speakers.get(tx, s.id, "S3"))?.name).toBeNull();
    // The transcript no longer renames a voice Fiber recognised.
    expect(await speakers.setName(tx, s.id, "S1", { name: "Tom Keene", role: null, confidence: 0.99, quote: "I'm Tom Keene", callId: 0 })).toBeNull();
    expect(loads).toBe(1);
  });
});

test("known voices that fail to load are asked for again only after a wait", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 5 });
    let clock = 0;
    let loads = 0;
    const matcher = createVoiceMatcher({
      db: tx, hub: createHub(10), sessionId: s.id, now: () => clock,
      load: async () => { if (++loads === 1) throw new Error("fiber is down"); return [lisa]; },
    });
    const voice = [{ speaker_id: "S1", n: 5, embedding: [1, 0, 0] }];
    await matcher.onVoices(voice);
    await matcher.onVoices(voice);
    expect(loads).toBe(1);
    clock = 5 * 60_000;
    await matcher.onVoices(voice);
    expect(loads).toBe(2);
    expect((await speakers.get(tx, s.id, "S1"))?.name).toBe("Lisa Abramowicz");
  });
});
