import { expect, test } from "vitest";

import { decide, type PlanSource, type Running } from "../src/schedule/decide";

const src = (id: string, priority: number, enabled = true): PlanSource => ({ id, url: "https://x/" + id, priority, enabled });
const run = (sourceId: string, priority = 2): Running => ({ sessionId: "s-" + sourceId, sourceId, priority });
const ids = (l: PlanSource[]) => l.map((s) => s.id);

test("two slots, three live sources: the two best start, the third waits", () => {
  const d = decide({ slots: 2, sources: [src("c", 2), src("b", 2), src("a", 1)], live: new Set(["a", "b", "c"]), running: [] });
  expect(ids(d.start)).toEqual(["a", "b"]);
  expect(d.stop).toEqual([]);
  expect(d.waiting).toEqual(["c"]);
});

test("a higher priority going live takes the lowest slot", () => {
  const sources = [src("a", 1), src("b", 2), src("c", 2)];
  const live = new Set(["a", "b", "c"]);
  const d = decide({ slots: 2, sources, live, running: [run("b"), run("c")] });
  expect(d.stop).toEqual(["s-c"]);
  expect(ids(d.start)).toEqual(["a"]);
  const again = decide({ slots: 2, sources, live, running: [run("a", 1), run("b")] });
  expect(again).toEqual({ start: [], stop: [], waiting: ["c"], startVideos: [], stopVideos: [] });
});

test("lowering slots stops the lowest", () => {
  const sources = [src("a", 1), src("b", 2)];
  const live = new Set(["a", "b"]);
  expect(decide({ slots: 1, sources, live, running: [run("a", 1), run("b")] }).stop).toEqual(["s-b"]);
  expect(decide({ slots: 1, sources, live, running: [run("a", 1)] })).toEqual({ start: [], stop: [], waiting: ["b"], startVideos: [], stopVideos: [] });
});

test("a switched-off source is stopped and frees its slot", () => {
  const d = decide({ slots: 2, sources: [src("a", 1), src("b", 2, false), src("c", 3)], live: new Set(["a", "b", "c"]), running: [run("a", 1), run("b")] });
  expect(d.stop).toEqual(["s-b"]);
  expect(ids(d.start)).toEqual(["c"]);
});

test("a probe miss keeps a running session", () => {
  const d = decide({ slots: 2, sources: [src("a", 1)], live: new Set(), running: [run("a", 1)] });
  expect(d).toEqual({ start: [], stop: [], waiting: [], startVideos: [], stopVideos: [] });
});

test("slots 0 stops everything", () => {
  const d = decide({ slots: 0, sources: [src("a", 1)], live: new Set(["a"]), running: [run("a", 1)] });
  expect(d.stop).toEqual(["s-a"]);
  expect(d.start).toEqual([]);
  expect(d.waiting).toEqual(["a"]);
});

test("a source removed from the plan is stopped", () => {
  expect(decide({ slots: 2, sources: [], live: new Set(), running: [run("gone")] }).stop).toEqual(["s-gone"]);
});

test("ties break by id", () => {
  const d = decide({ slots: 1, sources: [src("b", 1), src("a", 1)], live: new Set(["a", "b"]), running: [] });
  expect(ids(d.start)).toEqual(["a"]);
  expect(d.waiting).toEqual(["b"]);
});

test("a duplicate session for one source gives its slot back", () => {
  const d = decide({ slots: 2, sources: [src("a", 1)], live: new Set(["a"]), running: [run("a", 1), { sessionId: "dup", sourceId: "a", priority: 1 }] });
  expect(d.stop).toEqual(["dup"]);
});


// Video runs share the slots with live streams.
const vid = (id: string) => ({ video_id: id, source_id: "youtube-links", url: "https://www.youtube.com/watch?v=" + id, images: false, requested_at: null });
const vrun = (id: string, createdAt: number) => ({ sessionId: "v-" + id, videoId: id, createdAt });
const vids = (l: { video_id: string }[]) => l.map((v) => v.video_id);

test("queued videos take the slots live streams leave, oldest request first", () => {
  const d = decide({ slots: 5, sources: [src("a", 1), src("b", 2)], live: new Set(["a", "b"]), running: [run("a", 1), run("b")], videos: [vid("v1"), vid("v2"), vid("v3"), vid("v4")], runningVideos: [], other: 0 });
  expect(vids(d.startVideos)).toEqual(["v1", "v2", "v3"]);
  expect([d.start, d.stop, d.stopVideos, d.waiting]).toEqual([[], [], [], []]);
});

test("a stream that goes live waits for a slot rather than stop a running video", () => {
  const videos = ["v1", "v2", "v3", "v4", "v5"].map(vid);
  const d = decide({ slots: 5, sources: [src("a", 1)], live: new Set(["a"]), running: [], videos, runningVideos: videos.map((v, i) => vrun(v.video_id, i)), other: 0 });
  expect(d).toEqual({ start: [], stop: [], waiting: ["a"], startVideos: [], stopVideos: [] });
  // One video done: the stream takes that slot before the next queued video does.
  const next = decide({ slots: 5, sources: [src("a", 1)], live: new Set(["a"]), running: [], videos: [...videos.slice(1), vid("v6")], runningVideos: videos.slice(1).map((v, i) => vrun(v.video_id, i)), other: 0 });
  expect([ids(next.start), vids(next.startVideos), next.stopVideos]).toEqual([["a"], [], []]);
});

test("live streams still displace one another by priority, and no video starts in a full box", () => {
  const sources = [src("a", 0), src("b", 1), src("c", 2)];
  const d = decide({ slots: 2, sources, live: new Set(["a", "b", "c"]), running: [run("b", 1), run("c", 2)], videos: [vid("v1")], runningVideos: [], other: 0 });
  expect([ids(d.start), d.stop, vids(d.startVideos), d.stopVideos]).toEqual([["a"], ["s-c"], [], []]);
});

test("lowering the slots stops videos before live streams, newest first", () => {
  const sources = [src("a", 1), src("b", 2)];
  const base = { sources, live: new Set(["a", "b"]), running: [run("a", 1), run("b")], videos: [vid("v1"), vid("v2"), vid("v3")], runningVideos: [vrun("v2", 20), vrun("v3", 30), vrun("v1", 10)], other: 0 };
  const two = decide({ ...base, slots: 2 });
  expect([two.stop, [...two.stopVideos].sort(), two.startVideos]).toEqual([[], ["v-v1", "v-v2", "v-v3"], []]);
  const three = decide({ ...base, slots: 3 });
  expect([three.stop, three.stopVideos, three.startVideos]).toEqual([[], ["v-v2", "v-v3"], []]);
  // With no room even for the live streams, the lower one goes too.
  const one = decide({ ...base, slots: 1 });
  expect([one.stop, one.stopVideos.length]).toEqual([["s-b"], 3]);
});

test("a running video that left the plan is stopped, and its slot goes to the next in the queue", () => {
  const d = decide({ slots: 2, sources: [], live: new Set(), running: [], videos: [vid("v2"), vid("v3")], runningVideos: [vrun("v1", 1), vrun("v2", 2)], other: 0 });
  expect([d.stopVideos, vids(d.startVideos)]).toEqual([["v-v1"], ["v3"]]);
});

test("a second run of one video gives its slot back", () => {
  const d = decide({ slots: 3, sources: [], live: new Set(), running: [], videos: [vid("v1")], runningVideos: [vrun("v1", 1), { sessionId: "dup", videoId: "v1", createdAt: 2 }], other: 0 });
  expect([d.stopVideos, d.startVideos]).toEqual([["dup"], []]);
});

test("a session started by hand holds a slot", () => {
  const d = decide({ slots: 3, sources: [], live: new Set(), running: [], videos: [vid("v1"), vid("v2")], runningVideos: [], other: 2 });
  expect(vids(d.startVideos)).toEqual(["v1"]);
  const full = decide({ slots: 2, sources: [src("a", 1)], live: new Set(["a"]), running: [], videos: [vid("v1")], runningVideos: [], other: 2 });
  expect([full.start, full.waiting, full.startVideos]).toEqual([[], ["a"], []]);
});
