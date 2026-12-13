import assert from "node:assert/strict";
import { test } from "node:test";
import { PIPELINES } from "./index.ts";
import { DATA_W, PROCESS_W, groupSize, layoutPipeline, parentsOf } from "./layout.ts";
import type { Pipeline, Step } from "./types.ts";

const step = (id: string, over: Partial<Step> = {}): Step => ({ id, band: "box", role: "step", title: id, runs: "", does: "", produces: [{ name: id, where: "", fields: [] }], ...over });
// a -> b and c side by side (two lanes) -> d joins them -> e in Fiber.
const diamond: Pipeline = {
  id: "t", label: "T", summary: "",
  steps: [
    step("a", { role: "in" }),
    step("b", { lane: "audio" }),
    step("c", { lane: "picture", after: ["a"], optional: "when asked" }),
    step("d", { after: ["b", "c"], produces: [{ name: "d1", where: "", fields: [] }, { name: "d2", where: "", fields: [] }] }),
    step("e", { band: "fiber", role: "out" }),
  ],
};
type Laid = ReturnType<typeof layoutPipeline>;
const at = (l: Laid, id: string) => l.nodes.find((n) => n.id === id)!;
const midX = (n: { x: number; w: number }) => n.x + n.w / 2;
const overlap = (a: { x: number; y: number; w: number; h: number }, b: typeof a) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test("a step follows the one before it unless it says what it follows", () => {
  assert.deepEqual(parentsOf(diamond), [[], [0], [0], [1, 2], [3]]);
});

test("each step is its process with its outputs under it; a later step sits lower", () => {
  const l = layoutPipeline(diamond);
  assert.deepEqual(l.nodes.map((n) => n.id), ["p0", "g0", "p1", "g1", "p2", "g2", "p3", "g3", "p4", "g4"]);
  for (const i of [0, 1, 2, 3, 4]) {
    assert.ok(at(l, `g${i}`).y > at(l, `p${i}`).y + at(l, `p${i}`).h, `g${i} under p${i}`);
    assert.equal(midX(at(l, `g${i}`)), midX(at(l, `p${i}`)));
  }
  assert.ok(at(l, "p0").y < at(l, "p1").y && at(l, "p1").y < at(l, "p3").y && at(l, "p3").y < at(l, "p4").y);
});

test("two steps that follow the same step sit side by side, each in its lane's column", () => {
  const l = layoutPipeline(diamond);
  assert.equal(at(l, "p1").y, at(l, "p2").y);
  assert.notEqual(at(l, "p1").x, at(l, "p2").x);
  // Picture is drawn left of audio, and the lanes are labelled where they start.
  assert.ok(at(l, "p2").x < at(l, "p1").x);
  assert.deepEqual(l.lanes.map((x) => x.lane), ["picture", "audio"]);
  assert.equal(l.lanes[0].x, at(l, "p2").x);
  assert.ok(l.lanes[0].y < at(l, "p2").y);
});

test("one line from a process to its outputs, and one for every step it follows", () => {
  const e = layoutPipeline(diamond).edges.map((x) => `${x.source}>${x.target}`).sort();
  assert.deepEqual(e, ["g0>p1", "g0>p2", "g1>p3", "g2>p3", "g3>p4", "p0>g0", "p1>g1", "p2>g2", "p3>g3", "p4>g4"]);
});

test("outputs sit in a row under a step with no lane and in a stack inside a lane", () => {
  assert.deepEqual(groupSize(1), { w: DATA_W, h: 58, pad: 0, card: DATA_W });
  assert.equal(groupSize(3).w, 3 * DATA_W + 2 * 12 + 16);
  assert.deepEqual(groupSize(1, true), { w: PROCESS_W, h: 58, pad: 0, card: PROCESS_W });
  assert.deepEqual(groupSize(2, true), { w: PROCESS_W, h: 2 * 58 + 12 + 16, pad: 8, card: PROCESS_W - 16 });
  for (const p of PIPELINES) {
    const l = layoutPipeline(p);
    for (const [i, s] of p.steps.entries()) {
      const g = groupSize(s.produces.length, !!s.lane);
      assert.deepEqual([at(l, `g${i}`).w, at(l, `g${i}`).h], [g.w, g.h], s.id);
    }
  }
});

for (const p of PIPELINES) {
  test(`${p.id}: no two nodes overlap, and every band encloses its own nodes and not the next band`, () => {
    const l = layoutPipeline(p);
    for (const [i, a] of l.nodes.entries()) for (const b of l.nodes.slice(i + 1)) assert.ok(!overlap(a, b), `${a.id} overlaps ${b.id}`);
    // One band per place the pipeline runs in, in the order it passes through them (X runs in Fiber alone).
    assert.deepEqual(l.bands.map((b) => b.band), ["box", "https", "fiber"].filter((b) => p.steps.some((s) => s.band === b)));
    for (const n of l.nodes) {
      const b = l.bands.find((x) => x.band === p.steps[n.step].band)!;
      assert.ok(n.y >= b.y && n.y + n.h <= b.y + b.h && n.x >= b.x && n.x + n.w <= b.x + b.w, n.id);
    }
    for (let i = 1; i < l.bands.length; i++) assert.ok(l.bands[i].y > l.bands[i - 1].y + l.bands[i - 1].h);
  });

  test(`${p.id}: a line between two steps turns in the space between rows and never runs down through another node`, () => {
    const l = layoutPipeline(p);
    for (const e of l.edges) {
      if (e.centerY === undefined) continue;
      const [s, t] = [at(l, e.source), at(l, e.target)];
      const others = l.nodes.filter((n) => n.id !== s.id && n.id !== t.id);
      // The route: down from the source, across at centerY, down to the target.
      const runs = [
        { x: midX(s), y0: s.y + s.h, y1: e.centerY },
        { x: midX(t), y0: e.centerY, y1: t.y },
      ];
      assert.ok(e.centerY > s.y + s.h && e.centerY < t.y, `${e.id} turns between its ends`);
      for (const n of others) {
        assert.ok(!(e.centerY >= n.y && e.centerY <= n.y + n.h && n.x < Math.max(midX(s), midX(t)) && n.x + n.w > Math.min(midX(s), midX(t))), `${e.id} runs across ${n.id}`);
        for (const r of runs) assert.ok(!(r.x > n.x && r.x < n.x + n.w && r.y0 < n.y + n.h && r.y1 > n.y), `${e.id} runs down through ${n.id}`);
      }
    }
  });
}
