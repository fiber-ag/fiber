import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { PIPELINES, pickPipeline } from "./index.ts";
import { fiberColumns, isColumn } from "./schema.ts";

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

test("the stream pipeline starts with its input and ends with its output", () => {
  const s = pickPipeline("stream");
  assert.equal(s.steps[0].role, "in");
  assert.equal(s.steps.at(-1)!.role, "out");
  assert.ok(s.steps.every((x) => x.produces.length > 0));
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

test("an unknown or missing section falls back to the first pipeline", () => {
  assert.equal(pickPipeline("nope").id, PIPELINES[0].id);
  assert.equal(pickPipeline(undefined).id, PIPELINES[0].id);
});
