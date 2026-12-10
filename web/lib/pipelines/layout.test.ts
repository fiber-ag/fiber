import assert from "node:assert/strict";
import { test } from "node:test";
import { STREAM } from "./stream.ts";
import { groupSize, layoutPipeline, DATA_W } from "./layout.ts";
import type { Pipeline } from "./types.ts";

const tiny: Pipeline = {
  id: "t",
  label: "T",
  summary: "",
  steps: [
    { band: "box", role: "in", title: "A", runs: "", does: "", produces: [{ name: "a", where: "", fields: [] }] },
    { band: "box", role: "step", title: "B", runs: "", does: "", produces: [{ name: "b1", where: "", fields: [] }, { name: "b2", where: "", fields: [] }] },
    { band: "fiber", role: "out", title: "C", runs: "", does: "", produces: [{ name: "c", where: "", fields: [] }] },
  ],
};
const at = (l: ReturnType<typeof layoutPipeline>, id: string) => l.nodes.find((n) => n.id === id)!;
const midY = (n: { y: number; h: number }) => n.y + n.h / 2;

test("one row per step: the process, then its outputs framed together to the right", () => {
  const l = layoutPipeline(tiny);
  assert.deepEqual(l.nodes.map((n) => n.id), ["p0", "g0", "p1", "g1", "p2", "g2"]);
  for (const i of [0, 1, 2]) {
    assert.equal(midY(at(l, `g${i}`)), midY(at(l, `p${i}`)));
    assert.ok(at(l, `g${i}`).x > at(l, `p${i}`).x + at(l, `p${i}`).w);
  }
  assert.ok(at(l, "p0").y < at(l, "p1").y && at(l, "p1").y < at(l, "p2").y);
});

test("a step has one line in from the previous outputs and one line out to its own", () => {
  const e = layoutPipeline(tiny).edges.map((x) => `${x.source}>${x.target}`);
  assert.deepEqual(e, ["p0>g0", "g0>p1", "p1>g1", "g1>p2", "p2>g2"]);
});

test("a frame is exactly as wide as its cards; a single card has no frame padding", () => {
  assert.deepEqual(groupSize(1), { w: DATA_W, h: 58, pad: 0 });
  assert.equal(groupSize(3).w, 3 * DATA_W + 2 * 12 + 16);
  const l = layoutPipeline(STREAM);
  for (const [i, s] of STREAM.steps.entries()) assert.equal(at(l, `g${i}`).w, groupSize(s.produces.length).w);
});

test("one band per run of steps, each enclosing its nodes, without overlapping the next", () => {
  const l = layoutPipeline(STREAM);
  assert.deepEqual(l.bands.map((b) => b.band), ["box", "https", "fiber"]);
  for (const n of l.nodes) {
    const b = l.bands.find((x) => x.band === STREAM.steps[n.step].band)!;
    assert.ok(n.y >= b.y && n.y + n.h <= b.y + b.h && n.x >= b.x && n.x + n.w <= b.x + b.w, n.id);
  }
  for (let i = 1; i < l.bands.length; i++) assert.ok(l.bands[i].y > l.bands[i - 1].y + l.bands[i - 1].h);
});
