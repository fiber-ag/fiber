import { afterAll, expect, test } from "vitest";

import { SettleConfig } from "../src/contracts";
import { closePool } from "../src/db";
import { createHub } from "../src/realtime/hub";
import { createSettler, settleFinal, settlerFactory } from "../src/ingest/settler";
import * as outbox from "../src/repositories/outbox";
import * as segments from "../src/repositories/segments";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import { inRollback } from "./db";

afterAll(closePool);

type Db = Parameters<typeof segments.insert>[0];
const config = SettleConfig.parse({ settle_s: 180 });

// One 10 s segment per 10 s of stream: S1 for the first half of the range, S2 for the second, alternating every 100 s.
async function fill(db: Db, sessionId: string, to = 400): Promise<void> {
  for (let t0 = 0; t0 < to; t0 += 10) {
    const speaker = Math.floor(t0 / 100) % 2 === 0 ? "S1" : "S2";
    await segments.insert(db, sessionId, {
      t0,
      t1: t0 + 10,
      text: "w",
      words: [{ w: `w${t0}`, t0, t1: t0 + 10, p: 1, speaker_id: speaker }],
    });
  }
}
const w = (text: string, t0: number, t1: number, speaker: string) => ({ w: text, t0, t1, p: 1, speaker_id: speaker });
const text = (turns: { text: string }[]) => turns.map((r) => r.text).join(" ");
// Six words in one segment: w0..w2 by S1, w3..w5 by S2.
const six = (db: Db, sessionId: string) =>
  segments.insert(db, sessionId, {
    t0: 0, t1: 6, text: "w0 w1 w2 w3 w4 w5",
    words: Array.from({ length: 6 }, (_, i) => w(`w${i}`, i, i + 1, i < 3 ? "S1" : "S2")),
  });
const rows = async (db: Db, id: string) => outbox.unsent(db, id, 1000);

test("only turns that ended by upTo - settle_s are written, and a repeat run adds nothing", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await fill(tx, s.id);
    const settler = createSettler({ db: tx, sessionId: s.id, config });
    await settler.tick(300);
    const first = await rows(tx, s.id);
    expect(first.map((r) => [r.t0, r.t1, r.speaker_id])).toEqual([[0, 100, "S1"]]);
    await settler.tick(300);
    expect(await rows(tx, s.id)).toEqual(first);
  });
});

test("the final run writes the rest with the survivor's id and leaves earlier rows alone", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await fill(tx, s.id);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 400 });
    await speakers.upsert(tx, s.id, { speakerId: "S2", firstSeenT: 100, lastSeenT: 400 });
    const settler = createSettler({ db: tx, sessionId: s.id, config });
    await settler.tick(300);
    const first = await rows(tx, s.id);
    await speakers.markMerged(tx, s.id, "S2", "S1");
    await settler.tick();
    const all = await rows(tx, s.id);
    expect(all.slice(0, first.length)).toEqual(first);
    // S2's turns now read as S1's, so everything after the first row is one run.
    expect(all.map((r) => [r.t0, r.speaker_id])).toEqual([[0, "S1"], [100, "S1"]]);
    expect(all.at(-1)?.t1).toBe(400);
  });
});

test("the final run marks the session settled; a normal run does not", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await fill(tx, s.id);
    const settledAt = async () => (await tx.query("select settled_at from push_state where session_id = $1", [s.id])).rows[0]?.settled_at ?? null;
    const settler = createSettler({ db: tx, sessionId: s.id, config });
    await settler.tick(300);
    expect(await settledAt()).toBeNull();
    await settler.tick();
    expect(await settledAt()).not.toBeNull();
  });
});

test("a final run that fails does not mark the session settled", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await fill(tx, s.id);
    const failing = new Proxy(tx, {
      get: (target, prop, receiver) => {
        if (prop === "query") {
          return (text: string, ...rest: unknown[]) =>
            typeof text === "string" && text.includes("insert into outbox_turns") ? Promise.reject(new Error("append failed")) : (target.query as Function)(text, ...rest);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await createSettler({ db: failing, sessionId: s.id, config }).tick();
    expect((await tx.query("select 1 from push_state where session_id = $1 and settled_at is not null", [s.id])).rowCount).toBe(0);
  });
});

test("a turn is never emitted twice across runs", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await fill(tx, s.id);
    const settler = createSettler({ db: tx, sessionId: s.id, config });
    for (const upTo of [200, 260, 320]) await settler.tick(upTo);
    await settler.tick();
    const all = await rows(tx, s.id);
    expect(all.map((r) => r.seq)).toEqual(all.map((_, i) => i + 1));
    expect(new Set(all.map((r) => r.t0)).size).toBe(all.length);
    expect(all.map((r) => r.t0)).toEqual([0, 100, 200, 300]);
  });
});

test("overlapping word times at a speaker change lose no word", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await segments.insert(tx, s.id, { t0: 0, t1: 3, text: "A B C", words: [w("A", 0, 1.02, "S1"), w("B", 1.0, 2, "S2"), w("C", 2, 3, "S2")] });
    const settler = createSettler({ db: tx, sessionId: s.id, config: SettleConfig.parse({ settle_s: 0 }) });
    await settler.tick(10);
    expect((await rows(tx, s.id)).map((r) => r.text)).toEqual(["A"]);
    await settler.tick();
    expect(text(await rows(tx, s.id))).toBe("A B C");
  });
});

test("a turn with a later end than its successor loses no word", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await segments.insert(tx, s.id, {
      t0: 0, t1: 300, text: "X Y Z W",
      words: [w("X", 0, 1, "S1"), w("Y", 1, 300, "S1"), w("Z", 2, 3, "S2"), w("W", 3, 4, "S1")],
    });
    const settler = createSettler({ db: tx, sessionId: s.id, config: SettleConfig.parse({ settle_s: 0 }) });
    await settler.tick(100); // Z has ended by now, but the S1 turn before it has not
    expect(await rows(tx, s.id)).toEqual([]);
    await settler.tick();
    expect(text(await rows(tx, s.id))).toBe("X Y Z W");
  });
});

test("a relabel between runs loses and repeats no word", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    const seg = await six(tx, s.id);
    const settler = createSettler({ db: tx, sessionId: s.id, config: SettleConfig.parse({ settle_s: 0 }) });
    await settler.tick(100);
    expect(await outbox.cursor(tx, s.id)).toMatchObject({ segmentId: seg.id, word: 2 });
    await segments.updateWords(tx, seg.id, seg.words.map((x, i) => ({ ...x, speaker_id: i >= 2 && i <= 4 ? "S3" : "S1" })));
    await settler.tick();
    expect(text(await rows(tx, s.id))).toBe("w0 w1 w2 w3 w4 w5");
  });
});

test("a merge between runs keeps every word once", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await six(tx, s.id);
    await speakers.upsert(tx, s.id, { speakerId: "S1", firstSeenT: 0, lastSeenT: 6 });
    await speakers.upsert(tx, s.id, { speakerId: "S2", firstSeenT: 3, lastSeenT: 6 });
    const settler = createSettler({ db: tx, sessionId: s.id, config: SettleConfig.parse({ settle_s: 0 }) });
    await settler.tick(100);
    await speakers.markMerged(tx, s.id, "S2", "S1");
    await settler.tick();
    const all = await rows(tx, s.id);
    expect(text(all)).toBe("w0 w1 w2 w3 w4 w5");
    expect(all.map((r) => r.speaker_id)).toEqual(["S1", "S1"]);
  });
});

test("a segment without words is emitted once as one unlabelled turn", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await segments.insert(tx, s.id, { t0: 0, t1: 4, text: "music plays", words: [] });
    const settler = createSettler({ db: tx, sessionId: s.id, config: SettleConfig.parse({ settle_s: 0 }) });
    await settler.tick();
    await settler.tick();
    expect((await rows(tx, s.id)).map((r) => [r.speaker_id, r.text])).toEqual([[null, "music plays"]]);
  });
});

test("the factory refuses a negative settle_s and defaults the interval to 15", () => {
  expect(SettleConfig.parse({ live_edge: true }).settle_interval_s).toBe(15);
  const make = (config: Record<string, unknown>) => settlerFactory()({ db: {} as Db, hub: createHub(1), sessionId: "x", config });
  expect(make({ live_edge: true })).not.toBeNull();
  expect(() => make({ settle_s: -1 })).toThrow();
});

test("settleFinal writes the rest and marks the session settled; it throws when that fails", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await fill(tx, s.id);
    await settleFinal(tx, s.id);
    expect((await rows(tx, s.id)).length).toBeGreaterThan(0);
    expect((await tx.query("select 1 from push_state where session_id = $1 and settled_at is not null", [s.id])).rowCount).toBe(1);
  });
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {} });
    await fill(tx, s.id);
    const failing = new Proxy(tx, {
      get: (target, prop, receiver) =>
        prop === "query"
          ? (text: string, ...rest: unknown[]) =>
              typeof text === "string" && text.includes("insert into outbox_turns") ? Promise.reject(new Error("append failed")) : (target.query as Function)(text, ...rest)
          : Reflect.get(target, prop, receiver),
    });
    await expect(settleFinal(failing, s.id)).rejects.toThrow("append failed");
    expect((await tx.query("select 1 from push_state where session_id = $1 and settled_at is not null", [s.id])).rowCount).toBe(0);
  });
});


// Video runs settle once, at the end, and only when their whole-file speaker pass landed.
const videoRun = (tx: Db) => sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", sourceFile: null, config: {}, sourceId: "youtube-links", kind: "video" });
const settledAt = async (tx: Db, id: string) => (await tx.query("select settled_at from push_state where session_id = $1", [id])).rows[0]?.settled_at ?? null;

test("a video run settles nothing while it is read, and everything at the end once its speakers are in", async () => {
  await inRollback(async (tx) => {
    const s = await videoRun(tx);
    await fill(tx, s.id);
    const settler = settlerFactory()({ db: tx, hub: createHub(10), sessionId: s.id, config: {}, kind: "video" })!;
    await settler.tick(300);
    await settler.tick(400);
    expect(await rows(tx, s.id)).toEqual([]);
    expect(await settledAt(tx, s.id)).toBeNull();
    await sessions.markComplete(tx, s.id);
    await settler.tick(400);
    expect(await rows(tx, s.id)).toEqual([]);
    await settler.flush();
    expect((await rows(tx, s.id)).map((r) => [r.t0, r.t1, r.speaker_id])).toEqual([[0, 100, "S1"], [100, 200, "S2"], [200, 300, "S1"], [300, 400, "S2"]]);
    expect(await settledAt(tx, s.id)).not.toBeNull();
  });
});

test("a video run without its speaker pass settles as nothing: no turn is written, and the pusher may finish it", async () => {
  await inRollback(async (tx) => {
    const s = await videoRun(tx);
    await fill(tx, s.id);
    await settleFinal(tx, s.id);
    expect(await rows(tx, s.id)).toEqual([]);
    expect(await settledAt(tx, s.id)).not.toBeNull();
  });
});

test("a recording in which nobody was told apart still settles, with no speaker on its turns", async () => {
  await inRollback(async (tx) => {
    const s = await videoRun(tx);
    await segments.insert(tx, s.id, { t0: 0, t1: 6, text: "music then a voice", words: [{ w: "music", t0: 0, t1: 3, p: 1, speaker_id: null }, { w: "voice", t0: 3, t1: 6, p: 1, speaker_id: null }] });
    await sessions.markComplete(tx, s.id);
    await settleFinal(tx, s.id);
    expect((await rows(tx, s.id)).map((r) => [r.speaker_id, r.text])).toEqual([[null, "music voice"]]);
  });
});

test("a video run's words are never counted as airings of its source", async () => {
  await inRollback(async (tx) => {
    const line = "subscribers can watch the whole programme on the hub every single weekday morning from six";
    const words = line.split(" ").map((x, i) => w(x, i, i + 1, "S1"));
    const count = async () => Number((await tx.query("select count(*) from heard_runs where source = 'youtube-links'")).rows[0].count);
    const video = await videoRun(tx);
    await segments.insert(tx, video.id, { t0: 0, t1: words.length, text: line, words });
    await sessions.markComplete(tx, video.id);
    await settleFinal(tx, video.id);
    expect((await rows(tx, video.id)).length).toBe(1);
    expect(await count()).toBe(0);
    // The same words on a live session of that source are counted: the check itself works.
    const live = await sessions.create(tx, { sourceUrl: null, sourceFile: "x.wav", config: {}, sourceId: "youtube-links" });
    await segments.insert(tx, live.id, { t0: 0, t1: words.length, text: line, words });
    await settleFinal(tx, live.id);
    expect(await count()).toBeGreaterThan(0);
  });
});
