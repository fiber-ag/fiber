import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

import { fakeLlm } from "../src/agents/__fakes__/fake-llm";
import { type LiveEvent, VideoNameConfig } from "../src/contracts";
import { closePool } from "../src/db";
import { createVideoNamer, videoNamerFactory } from "../src/ingest/video-namer";
import { createHub } from "../src/realtime/hub";
import * as calls from "../src/repositories/calls";
import * as names from "../src/repositories/names";
import * as segments from "../src/repositories/segments";
import * as sessions from "../src/repositories/sessions";
import * as speakers from "../src/repositories/speakers";
import * as thumbnails from "../src/repositories/thumbnails";
import { inRollback } from "./db";

afterAll(closePool);
// No test reaches YouTube: a thumbnail download finds nothing unless a test hands in its own fetch.
beforeEach(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 404 })));
afterEach(() => vi.unstubAllGlobals());

type Tx = Parameters<typeof sessions.create>[0];
const URL = "https://www.youtube.com/watch?v=QB5BNdBFujE";
const config = VideoNameConfig.parse({});
const CHAPTER = "00:20 - Katrina Dudley, Franklin Templeton";
const MEDIA = {
  title: "Bloomberg Surveillance", channel: "Bloomberg Television", channel_id: "UCx", description: `Today's show.\n00:00 - Open\n${CHAPTER}`,
  chapters: [{ t0: 0, title: "Open" }, { t0: 20, title: "Katrina Dudley, Franklin Templeton" }], tags: ["Jonathan Ferro"], published_at: null, duration_s: 60,
};
const say = (db: Tx, sessionId: string, t0: number, t1: number, text: string, speaker: string) => {
  const ws = text.split(" ");
  const step = (t1 - t0) / ws.length;
  return segments.insert(db, sessionId, { t0, t1, text, words: ws.map((w, i) => ({ w, t0: t0 + i * step, t1: t0 + (i + 1) * step, p: 1, speaker_id: speaker })) });
};
/** A finished video run: S1 opens, S2 holds the chapter from 20 s on. */
async function videoRun(tx: Tx, opts: { complete?: boolean; cfg?: Record<string, unknown> } = {}) {
  const s = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: opts.cfg ?? {}, sourceId: "youtube-links", kind: "video" });
  await sessions.setMedia(tx, s.id, MEDIA);
  for (const id of ["S1", "S2"]) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: 0, lastSeenT: 60 });
  await say(tx, s.id, 0, 18, "Good morning I'm Jonathan Farrow and this is Surveillance", "S1");
  await say(tx, s.id, 20, 24, "Our next guest joins us now", "S1");
  await say(tx, s.id, 24, 58, "Thanks the market is telling us that rates stay higher for longer", "S2");
  if (opts.complete !== false) await sessions.markComplete(tx, s.id);
  return s;
}
const answer = JSON.stringify({ proposals: [
  { speaker_id: "S2", name: "Katrina Dudley", role: null, proof: "chapter", confidence: 0.9, quote: CHAPTER },
  { speaker_id: "S1", name: "Jonathan Ferro", role: "host", proof: "quote", confidence: 0.95, quote: "Good morning I'm Jonathan Farrow and this is Surveillance" },
  { speaker_id: "S1", name: "Lisa Abramowicz", role: "host", proof: "quote", confidence: 0.9, quote: "she said hello" },
] });

test("the recording is named once, on the final run, with the description's names and spelling", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(100);
    const seen: LiveEvent[] = [];
    const s = await videoRun(tx);
    hub.subscribe(s.id, (e) => seen.push(e));
    const llm = fakeLlm(answer);
    const namer = createVideoNamer({ db: tx, hub, sessionId: s.id, llm: llm.client, config });
    // Stream time passing and interval ticks ask nothing.
    namer.advance(30);
    namer.advance(7200);
    await namer.tick(60);
    expect(llm.requests).toHaveLength(0);
    await namer.flush();
    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]?.model).toBe("sonnet");
    expect(llm.requests[0]?.user).toContain("## description\nToday's show.");
    expect(llm.requests[0]?.user).toContain("[00:24 S2] Thanks the market");
    const roster = await speakers.list(tx, s.id);
    expect(roster.map((r) => [r.speaker_id, r.name, r.role, r.name_source, r.name_confidence, r.name_quote])).toEqual([
      ["S1", "Jonathan Ferro", "host", "transcript", 0.95, "Good morning I'm Jonathan Farrow and this is Surveillance"],
      ["S2", "Katrina Dudley", "Franklin Templeton", "description", 0.8, CHAPTER],
    ]);
    // Every proposal is kept with its verdict.
    const call = (await calls.latest(tx, s.id, 5))[0]!;
    expect(call.step).toBe("name-video");
    expect((await names.forCall(tx, call.id)).map((p) => [p.speaker_id, p.name, p.status, p.reason])).toEqual([
      ["S2", "Katrina Dudley", "accepted", null],
      ["S1", "Jonathan Ferro", "accepted", null],
      ["S1", "Lisa Abramowicz", "rejected", "quote not in the transcript"],
    ]);
    expect(seen.map((e) => e.type)).toEqual(["call", "speaker", "speaker"]);
  });
});

test("no call is made for a run without its speaker pass, when everyone is already named, or when naming is off", async () => {
  await inRollback(async (tx) => {
    const hub = createHub(10);
    const llm = fakeLlm(answer);
    const incomplete = await videoRun(tx, { complete: false });
    await createVideoNamer({ db: tx, hub, sessionId: incomplete.id, llm: llm.client, config }).flush();

    const named = await videoRun(tx);
    await tx.query("update speakers set name = 'Jonathan Ferro', name_source = 'caption', name_confidence = 0.9 where session_id = $1 and speaker_id = 'S1'", [named.id]);
    await speakers.setVoiceName(tx, named.id, "S2", { name: "Katrina Dudley", role: null, similarity: 0.9 });
    await createVideoNamer({ db: tx, hub, sessionId: named.id, llm: llm.client, config }).flush();
    expect(llm.requests).toHaveLength(0);

    const factory = videoNamerFactory(llm.client);
    const off = await videoRun(tx, { cfg: { video_name: false } });
    expect(factory({ db: tx, hub, sessionId: off.id, config: { video_name: false }, kind: "video" })).toBeNull();
    expect(factory({ db: tx, hub, sessionId: off.id, config: {}, kind: "live" })).toBeNull();
    expect(factory({ db: tx, hub, sessionId: off.id, config: {} })).toBeNull();
    expect(factory({ db: tx, hub, sessionId: off.id, config: {}, kind: "video" })).not.toBeNull();
    expect(() => factory({ db: tx, hub, sessionId: off.id, config: { video_name_prompt: "v99" }, kind: "video" })).toThrow(/no prompt name-video\/v99/);
  });
});

test("a caption name is left alone, and only the unnamed speaker is named around it", async () => {
  await inRollback(async (tx) => {
    const s = await videoRun(tx);
    await tx.query("update speakers set name = 'Jon Ferro', name_source = 'caption', name_confidence = 0.9 where session_id = $1 and speaker_id = 'S1'", [s.id]);
    const llm = fakeLlm(answer);
    await createVideoNamer({ db: tx, hub: createHub(10), sessionId: s.id, llm: llm.client, config }).flush();
    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]?.user).toContain("S1: Jon Ferro (from caption)");
    const roster = await speakers.list(tx, s.id);
    expect(roster.map((r) => [r.speaker_id, r.name, r.name_source])).toEqual([["S1", "Jon Ferro", "caption"], ["S2", "Katrina Dudley", "description"]]);
  });
});

test("a model failure names nobody and does not throw, so the run goes on to settle", async () => {
  await inRollback(async (tx) => {
    const s = await videoRun(tx);
    const llm = fakeLlm(new Error("proxy down"));
    await expect(createVideoNamer({ db: tx, hub: createHub(10), sessionId: s.id, llm: llm.client, config }).flush()).resolves.toBeUndefined();
    expect((await speakers.list(tx, s.id)).map((r) => r.name)).toEqual([null, null]);
    const failed = (await calls.latest(tx, s.id, 5))[0]!;
    expect((await calls.get(tx, failed.id))?.error).toBe("proxy down");
  });
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3000, 1)]);
const thumbFetch = (async (url: string | URL | Request) => (String(url).includes("maxresdefault") ? new Response(JPEG) : new Response(null, { status: 404 }))) as typeof fetch;
const box = { x0: 0.1, y0: 0.6, x1: 0.2, y1: 0.8 };
const THUMB = JSON.stringify({ people: [
  { name: "Ann Host", role: "Editor | The Daily", handle: "@annhost", moderator: true, photo: box, card: box },
  { name: "Bob Guest", role: "CEO, Guestco", handle: null, moderator: false, photo: box, card: null },
  { name: "Solo", role: null, handle: null, moderator: false, photo: null, card: null },
] });

test("a run's thumbnail is read once: its moderator is named from a line of theirs, and the last voice left by code", async () => {
  await inRollback(async (tx) => {
    const s = await sessions.create(tx, { sourceUrl: URL, sourceFile: null, config: {}, sourceId: "youtube-links", kind: "video" });
    await sessions.setMedia(tx, s.id, { ...MEDIA, title: "Panel: the future", description: "A panel.", chapters: [], tags: [] });
    for (const id of ["S1", "S2"]) await speakers.upsert(tx, s.id, { speakerId: id, firstSeenT: 0, lastSeenT: 60 });
    await say(tx, s.id, 0, 20, "Welcome everyone joining me today is Bob Gest", "S1");
    await say(tx, s.id, 20, 58, "Thanks for having me the market is wide open", "S2");
    await sessions.markComplete(tx, s.id);
    const naming = JSON.stringify({ proposals: [
      { speaker_id: "S1", name: "Ann Host", role: "moderator", proof: "thumbnail", confidence: 0.9, quote: "Welcome everyone joining me today is Bob Gest" },
    ] });
    const llm = fakeLlm([THUMB, naming]);
    const namer = createVideoNamer({ db: tx, hub: createHub(100), sessionId: s.id, llm: llm.client, config, fetch: thumbFetch });
    await namer.flush();
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[0]?.images).toHaveLength(1);
    expect(llm.requests[0]?.user).toContain("Panel: the future");
    expect(llm.requests[1]?.user).toContain("## thumbnail\nAnn Host, Editor | The Daily (@annhost) [moderator]\nBob Guest, CEO, Guestco");
    const roster = await speakers.list(tx, s.id);
    expect(roster.map((r) => [r.speaker_id, r.name, r.role, r.name_source, r.name_confidence])).toEqual([
      ["S1", "Ann Host", "Editor | The Daily", "thumbnail", 0.8],
      ["S2", "Bob Guest", "CEO, Guestco", "thumbnail", 0.75],
    ]);
    const stored = await thumbnails.get(tx, s.id);
    expect(stored?.image?.equals(JPEG)).toBe(true);
    // "Solo" is one word: not a person the thumbnail can name.
    expect(stored?.people.map((p) => [p.name, p.handle, p.moderator, p.photo])).toEqual([["Ann Host", "@annhost", true, box], ["Bob Guest", null, false, box]]);
    // A second final run reads nothing again.
    await createVideoNamer({ db: tx, hub: createHub(100), sessionId: s.id, llm: llm.client, config, fetch: thumbFetch }).flush();
    expect(llm.requests.filter((r) => r.images?.length)).toHaveLength(1);
  });
});

test("a video with no thumbnail is named as before, and a thumbnail read can be turned off", async () => {
  await inRollback(async (tx) => {
    const s = await videoRun(tx);
    const llm = fakeLlm(answer);
    await createVideoNamer({ db: tx, hub: createHub(100), sessionId: s.id, llm: llm.client, config }).flush();
    expect(llm.requests).toHaveLength(1);
    expect(await thumbnails.get(tx, s.id)).toEqual({ image: null, people: [], callId: null });
    const s2 = await videoRun(tx);
    const off = fakeLlm(answer);
    await createVideoNamer({ db: tx, hub: createHub(100), sessionId: s2.id, llm: off.client, config: VideoNameConfig.parse({ thumbnail: false }), fetch: thumbFetch }).flush();
    expect(off.requests).toHaveLength(1);
    expect(await thumbnails.get(tx, s2.id)).toBeNull();
  });
});
