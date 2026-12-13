import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { PIPELINES, pickPipeline } from "./index.ts";
import { parentsOf } from "./layout.ts";
import { fiberColumns, isColumn } from "./schema.ts";
import type { Pipeline } from "./types.ts";

const DIR = new URL("../../../db/migrations/", import.meta.url);
const migrations = () => readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(new URL(f, DIR), "utf8"));

test("fiberColumns reads create table, then added, dropped and renamed columns in order", () => {
  const cols = fiberColumns([
    "create table a (\n  id bigserial primary key, -- the key\n  name text not null,\n  ref text references b,\n  unique (id, name),\n  check (name <> '')\n);",
    "alter table a add column extra int, add column if not exists more text;\nalter table a drop column name;",
    "alter table a rename column extra to bonus;",
    "create or replace view v as select a.id as row_id, coalesce(a.bonus, 0) as score, a.ref from a;",
  ]);
  assert.deepEqual([...cols.get("a")!].sort(), ["bonus", "id", "more", "ref"]);
  assert.deepEqual([...cols.get("v")!].sort(), ["ref", "row_id", "score"]);
});

test("every Fiber table and column a pipeline names exists in db/migrations", () => {
  const cols = fiberColumns(migrations());
  const missing: string[] = [];
  for (const p of PIPELINES)
    for (const s of p.steps)
      for (const e of s.produces) {
        if (!e.table) continue;
        const have = cols.get(e.table);
        if (!have) {
          missing.push(`${p.id}: table ${e.table}`);
          continue;
        }
        for (const f of e.fields) if (isColumn(f.name) && !have.has(f.name)) missing.push(`${p.id}: ${e.table}.${f.name}`);
      }
  assert.deepEqual(missing, []);
});

test("the page offers the live stream, the recorded video and X, live first", () => {
  assert.deepEqual(PIPELINES.map((p) => [p.id, p.label]), [["stream", "Live stream"], ["video", "Recorded video"], ["x", "X"]]);
  assert.equal(pickPipeline("video").id, "video");
  assert.equal(pickPipeline("nope").id, "stream");
  assert.equal(pickPipeline(undefined).id, "stream");
});

test("the x pipeline starts with its input and ends with its output", () => {
  const x = pickPipeline("x");
  assert.equal(x.id, "x");
  assert.equal(x.label, "X");
  assert.equal(x.steps[0].role, "in");
  assert.equal(x.steps.at(-1)!.role, "out");
  assert.ok(x.steps.every((s) => s.produces.length > 0));
  assert.deepEqual(
    x.steps.map((s) => s.live),
    ["crowd", "read", "trends", "topics", "search", "grow", "claims", "records"],
  );
});

/** Every step that a step's output reaches, directly or through other steps. */
function reaches(p: Pipeline, from: number): Set<number> {
  const parents = parentsOf(p);
  const seen = new Set<number>();
  for (let i = from + 1; i < p.steps.length; i++) if (parents[i].some((k) => k === from || seen.has(k))) seen.add(i);
  return seen;
}

for (const p of PIPELINES) {
  test(`${p.id}: a graph with one input and one output, where a step only follows steps listed before it`, () => {
    const ids = p.steps.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, "ids are unique");
    for (const [i, s] of p.steps.entries()) {
      // Following only earlier steps is what rules a cycle out.
      for (const a of s.after ?? []) assert.ok(ids.indexOf(a) >= 0 && ids.indexOf(a) < i, `${s.id} follows ${a}`);
      assert.ok(s.produces.length > 0, s.id);
    }
    assert.deepEqual(p.steps.filter((s) => s.role === "in").map((s) => s.id), [ids[0]]);
    assert.deepEqual(p.steps.filter((s) => s.role === "out").map((s) => s.id), [ids.at(-1)]);
    // Nothing is left dangling: every step but the output is read by a later one, and the input reaches them all.
    const parents = parentsOf(p);
    for (const [i, s] of p.steps.entries()) if (s.role !== "out") assert.ok(parents.some((ps) => ps.includes(i)), `${s.id} is read by nothing`);
    assert.equal(reaches(p, 0).size, p.steps.length - 1);
  });

  // Only what the GPU box runs has a picture and a sound to bring together.
  if (!p.steps.some((s) => s.lane)) continue;
  test(`${p.id}: the picture path and the audio path both end in Name speakers`, () => {
    const name = p.steps.findIndex((s) => s.title === "Name speakers");
    assert.ok(name > 0);
    for (const lane of ["picture", "audio"] as const) {
      const from = p.steps.flatMap((s, i) => (s.lane === lane ? [i] : []));
      assert.ok(from.length > 0, `a ${lane} lane`);
      assert.ok(from.some((i) => reaches(p, i).has(name)), `${lane} reaches Name speakers`);
      // And directly: the last step of the lane hands its output to the naming step.
      assert.ok(parentsOf(p)[name].some((k) => p.steps[k].lane === lane), `a ${lane} step feeds Name speakers`);
    }
  });
}

test("a live stream always reads the picture; a recorded video only when the run asks for it", () => {
  const picture = (id: string) => pickPipeline(id).steps.filter((s) => s.lane === "picture");
  assert.ok(picture("stream").length >= 3 && picture("stream").every((s) => s.optional === undefined));
  assert.ok(picture("video").length >= 3 && picture("video").every((s) => typeof s.optional === "string" && s.optional.length > 0));
});

test("both pipelines end with the same steps in Fiber", () => {
  const fiber = (id: string) => pickPipeline(id).steps.filter((s) => s.band === "fiber").map((s) => s.id);
  assert.deepEqual(fiber("video"), fiber("stream"));
  assert.ok(fiber("stream").length >= 5);
});
