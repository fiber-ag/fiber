import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";

// monitor.ts is server-only; outside Next the marker package throws on import, so it resolves to an empty module here.
registerHooks({ resolve: (spec, ctx, next) => (spec === "server-only" ? { url: "data:text/javascript,", shortCircuit: true } : next(spec, ctx)) });
const { COUNTS } = await import("./monitor.ts");

test("monitor counts edges of live claims only", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = "monitor_web_test_" + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into entities (id, type, name) values ('p:powell', 'person', 'Jerome Powell');
      insert into events (id, name, occurs_on, kind) values (1, 'FOMC meeting', '2026-12-17', 'scheduled');
      insert into stories (id, title, opened_at, last_claim_at) values (1, 'Rates', now(), now());
      insert into claims (id, statement, certainty, first_said_at, status) values
        (1, 'live', 'likely', now(), 'live'), (2, 'live too', 'likely', now(), 'live'),
        (3, 'retracted', 'likely', now(), 'retracted'), (4, 'merged', 'likely', now(), 'merged');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
        ('entity', 'p:powell', 'voices', 'claim', '1'), ('entity', 'p:powell', 'voices', 'claim', '3'), ('entity', 'p:powell', 'voices', 'claim', '4'),
        ('claim', '2', 'supports', 'claim', '1'), ('claim', '3', 'supports', 'claim', '1'), ('claim', '2', 'attacks', 'claim', '4'),
        ('claim', '1', 'refers_to', 'event', '1'), ('claim', '3', 'refers_to', 'event', '1'),
        ('claim', '1', 'in_story', 'story', '1'), ('claim', '4', 'in_story', 'story', '1');`);
    const [c] = (await db.query(COUNTS)).rows;
    assert.deepEqual([c.voices, c.voices_day, c.links, c.links_day, c.refers, c.in_story], [1, 1, 1, 1, 1, 1]);
    assert.equal(c.x_items_day, 0);
    assert.equal(c.x_cost_day, 0);
    assert.ok("x_last_error_day" in c);
    assert.ok("last_x_at" in c);

    await db.query(`
      insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
        (now(), 'apify/x', array['alice'], now() - interval '1 hour', 50, 0.0080, null, 'fresh'),
        (now(), 'apify/x', array['bob'], now() - interval '1 hour', 30, 0.0048, 'rate limit', 'fresh');`);
    const [c2] = (await db.query(COUNTS)).rows;
    assert.equal(c2.x_items_day, 80);
    assert.ok(Math.abs(c2.x_cost_day - 0.0128) < 1e-9, `expected 0.0128, got ${c2.x_cost_day}`);
    assert.equal(c2.x_last_error_day, 1);
    assert.equal(typeof c2.last_x_at, "number");
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
