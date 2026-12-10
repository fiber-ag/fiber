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
  expect(again).toEqual({ start: [], stop: [], waiting: ["c"] });
});

test("lowering slots stops the lowest", () => {
  const sources = [src("a", 1), src("b", 2)];
  const live = new Set(["a", "b"]);
  expect(decide({ slots: 1, sources, live, running: [run("a", 1), run("b")] }).stop).toEqual(["s-b"]);
  expect(decide({ slots: 1, sources, live, running: [run("a", 1)] })).toEqual({ start: [], stop: [], waiting: ["b"] });
});

test("a switched-off source is stopped and frees its slot", () => {
  const d = decide({ slots: 2, sources: [src("a", 1), src("b", 2, false), src("c", 3)], live: new Set(["a", "b", "c"]), running: [run("a", 1), run("b")] });
  expect(d.stop).toEqual(["s-b"]);
  expect(ids(d.start)).toEqual(["c"]);
});

test("a probe miss keeps a running session", () => {
  const d = decide({ slots: 2, sources: [src("a", 1)], live: new Set(), running: [run("a", 1)] });
  expect(d).toEqual({ start: [], stop: [], waiting: [] });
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
