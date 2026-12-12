import { afterAll, expect, test } from "vitest";

import { closePool } from "../src/db";
import { hearTurns } from "../src/ingest/promos";
import { isAired, isPromoVoice, runHashes } from "../src/pipeline/promos";
import type { Turn } from "../src/pipeline/turns";
import * as promos from "../src/repositories/promos";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

const PROMO = "The countdown is on. Everything you need to get the edge at the end of the market day, get ahead of tomorrow's trading with The Close, weekdays on Bloomberg.";
const LIVE = "Well I think the Fed is going to look through the tariff effect here because the labour market has softened a great deal since the summer.";
const turn = (speaker_id: string | null, text: string): Turn => ({ t0: 0, t1: 5, speaker_id, text, end: { segmentId: 1, word: 0 } });
const at = (minute: number) => () => new Date(Date.UTC(2026, 11, 11, 12, minute));

test("runHashes ignores case and punctuation, and a turn too short to judge has none", () => {
  expect(runHashes(PROMO)).toEqual(runHashes(PROMO.toUpperCase().replace(/[.,']/g, "")));
  expect(runHashes(PROMO).length).toBeGreaterThan(15);
  expect(runHashes("This is Bloomberg Surveillance with Jonathan Ferro.")).toEqual([]);
});

test("a turn is aired when most of its runs were, and a voice is a promo voice when most of its words are", () => {
  const hashes = runHashes(PROMO);
  expect(isAired(hashes, new Set(hashes))).toBe(true);
  // A recogniser hears a few words differently each time: most of the runs still match.
  expect(isAired(hashes, new Set(hashes.slice(0, Math.ceil(hashes.length * 0.6))))).toBe(true);
  expect(isAired(hashes, new Set(hashes.slice(0, 3)))).toBe(false);
  expect(isAired([], new Set())).toBe(false);
  expect(isPromoVoice(40, 50)).toBe(true);
  expect(isPromoVoice(40, 400)).toBe(false);
  expect(isPromoVoice(20, 20)).toBe(false);
});

test("a voice that reads promos aired before is a promo voice: nothing names it, and the name it had stays for when it speaks live", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
    const deps = { db: tx, sessionId: s.id, source: "bloomberg" };
    for (const id of ["S1", "S2"]) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: 0, lastSeenT: 5 });
    await tx.query(`update speakers set name = 'Ed Ludlow', name_confidence = 0.9, name_source = 'transcript' where session_id = $1 and speaker_id = 'S1'`, [s.id]);

    // Two earlier airings, in other sessions of the source. Heard again a minute later is still the same airing.
    await hearTurns({ ...deps, now: at(0) }, [turn(null, PROMO), turn("S2", LIVE)]);
    await hearTurns({ ...deps, now: at(1) }, [turn(null, PROMO)]);
    expect(await promos.airedBefore(tx, "bloomberg", runHashes(PROMO))).toEqual(new Set());
    await hearTurns({ ...deps, now: at(20) }, [turn(null, PROMO), turn("S2", LIVE.replace("Fed", "ECB"))]);

    // One reading is too few words to call a voice a promo voice; the second settles it.
    await hearTurns({ ...deps, now: at(40) }, [turn("S1", PROMO)]);
    expect((await speakers.get(tx, s.id, "S1"))?.promo).toBe(false);
    await hearTurns({ ...deps, now: at(55) }, [turn("S1", PROMO)]);
    expect(await speakers.get(tx, s.id, "S1")).toMatchObject({ promo: true, name: "Ed Ludlow" });
    expect((await speakers.get(tx, s.id, "S2"))?.promo).toBe(false);
    expect(await speakers.setCaptionName(tx, s.id, "S1", { name: "Jeny Yeung", role: null, share: 0.9, text: "JENY YEUNG", frameId: null as unknown as number })).toBeNull();
    expect(await speakers.setVoiceName(tx, s.id, "S1", { name: "Tom Keene", role: null, similarity: 0.99 })).toBeNull();
    expect(await promos.airedBefore(tx, "another channel", runHashes(PROMO))).toEqual(new Set());

    // The same voice then speaks live: once promos are the smaller part of its words it is a person again.
    const fresh = "Nvidia reports after the bell tonight and the options market is pricing a move of about six percent in either direction which is smaller than last quarter.";
    await hearTurns({ ...deps, now: at(56) }, [turn("S1", fresh), turn("S1", "And what I would watch is the data centre number because that is where every bit of the growth has come from this year.")]);
    expect(await speakers.get(tx, s.id, "S1")).toMatchObject({ promo: false, name: "Ed Ludlow" });
    expect(await speakers.setVoiceName(tx, s.id, "S1", { name: "Ed Ludlow", role: "Bloomberg Tech co-host", similarity: 0.93 })).toMatchObject({ name_source: "voiceprint" });
  });
});

test("prune drops the runs not heard for two weeks", async () => {
  await inRollback(async (tx) => {
    await promos.record(tx, "bloomberg", ["1", "2"], new Date("2026-11-20T00:00:00Z"));
    await promos.record(tx, "bloomberg", ["2"], new Date("2026-12-10T00:00:00Z"));
    await promos.prune(tx, new Date("2026-12-11T00:00:00Z"));
    expect((await tx.query(`select hash::text, airings from heard_runs where source = 'bloomberg'`)).rows).toEqual([{ hash: "2", airings: 2 }]);
  });
});
