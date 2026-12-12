import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";

// x-live.ts is server-only; outside Next the marker package throws on import, so it resolves to an empty module here.
registerHooks({ resolve: (spec, ctx, next) => (spec === "server-only" ? { url: "data:text/javascript,", shortCircuit: true } : next(spec, ctx)) });
const { xLive } = await import("./x-live.ts");

async function withTestDb<T>(suffix: string, fn: (db: ReturnType<typeof makePool>) => Promise<T>): Promise<T> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = `x_live_web_test_${process.pid}_${suffix}`;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    return await fn(db);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}

test("xLive lines from seeded rows", async () => {
  await withTestDb("seeded", async (db) => {
    // Fixed mid-day UTC timestamp so "today" timestamps never cross UTC midnight.
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const run1At = new Date(now - 10 * 60_000);
    const run2At = new Date(now - 2 * 60_000);
    const yesterday = new Date(now - 2 * 86_400_000);

    await db.query(
      `insert into x_accounts (handle, name, origin, status, added_at) values
         ('alice', 'Alice', 'seed', 'active', $1),
         ('bob', 'Bob', 'auto', 'active', $2),
         ('carol', 'Carol', 'owner', 'active', $1),
         ('dave', 'Dave', 'auto', 'removed', $1)`,
      [yesterday, run1At],
    );

    await db.query(
      `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
         ($1, 'apify/x', array['alice', 'bob'], $1, 50, 0.0080, null, 'fresh'),
         ($2, 'apify/x', array['carol'], $2, 30, 0.0048, 'timeout', 'fresh')`,
      [run1At, run2At],
    );

    const live = await xLive(db, { now });

    assert.ok(live.crowd.line.startsWith("3 active"), `unexpected crowd line: ${live.crowd.line}`);
    assert.ok(live.crowd.line.includes("0 dormant"), live.crowd.line);
    assert.ok(live.crowd.line.includes("1 removed"), live.crowd.line);
    assert.ok(live.crowd.line.includes("+1 today"), live.crowd.line);
    assert.equal(live.crowd.tone, "live");

    assert.ok(live.read.line.includes("2 runs"), live.read.line);
    assert.ok(live.read.line.includes("80 posts"), live.read.line);
    assert.ok(live.read.line.includes("$0.0128"), live.read.line);
    assert.ok(live.read.line.includes("last 2m ago"), live.read.line);
    assert.equal(live.read.tone, "warn");

    assert.equal(live.trends.tone, "idle");
    assert.equal(live.topics.line, "0 live · 0 retracted");
    assert.equal(live.topics.tone, "idle");
    assert.equal(live.search.line, "0 topics · 0 posts · $0.0000");
    assert.equal(live.search.tone, "idle");
    assert.equal(live.grow.line, "1 added today · 2 auto");
    assert.equal(live.grow.tone, "live");
    assert.equal(live.claims.line, "0 auto speakers · 0 claims in 24h");
    assert.equal(live.claims.tone, "idle");
    assert.equal(live.records.line, "0 predictions from X speakers");
    assert.equal(live.records.tone, "idle");
  });
});

test("xLive shows usage warning on read and covers trends, topics, search, claims, and records", async () => {
  await withTestDb("full", async (db) => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const recent = new Date(now - 5 * 60_000);

    await db.query(
      `insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2) on conflict (id) do nothing`,
    );

    await db.query(
      `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
         ($1, 'apify/x', array['topic:t:ai'], $1, 25, 0.0040, null, 'topic')`,
      [recent],
    );

    await db.query(
      `insert into x_usage_checks (checked_at, cycle_start, actual_usd, estimated_usd, warning) values
         ($1, $1, 1.50, 0.50, 'apify usage $1.5000 is more than 20% above estimate $0.5000')`,
      [recent],
    );

    await db.query(
      `insert into llm_calls (step, prompt_version, model, input, output, usage, created_at) values
         ('topics', 'v1', 'sonnet', 'posts', '{"topics":[]}', '{"cost_usd": 0.0125}', $1)`,
      [recent],
    );

    await db.query(
      `insert into entities (id, type, name, meta, created_at) values
         ('t:ai-agents', 'topic', 'AI Agents', '{"status":"live"}', $1),
         ('t:old-meme', 'topic', 'Old Meme', '{"status":"retracted"}', $1),
         ('p:x-alice', 'person', 'Alice', '{"x_handle":"alice","auto":true}', $1)`,
      [recent],
    );

    const ep = (
      await db.query<{ id: number }>(
        `insert into episodes (source_id, kind, url, title, published_at) values
           ('x', 'article', 'https://x.com/alice/status/1', 'Alice on X', $1) returning id`,
        [recent],
      )
    ).rows[0].id;
    const span = (
      await db.query<{ id: number }>(
        `insert into spans (episode_id, ord, text, char_start, char_end, said_at, person_id) values
           ($1, 0, 'BTC hits 200k by year end', 0, 24, $2, 'p:x-alice') returning id`,
        [ep, recent],
      )
    ).rows[0].id;
    const claim = (
      await db.query<{ id: number }>(
        `insert into claims (statement, kind, certainty, prediction, first_said_at, status, created_at) values
           ('BTC will hit 200k', 'prediction', 'likely', '{"type":"event","resolves_if":"BTC >= 200k"}', $1, 'live', $1) returning id`,
        [recent],
      )
    ).rows[0].id;
    await db.query(
      `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
         ('entity', 'p:x-alice', 'voices', 'claim', $1, '{}'),
         ('claim', $1, 'evidenced_by', 'span', $2, '{"attribution":"primary","speaker_source":"author","speaker_id":"p:x-alice","quote":"BTC hits 200k"}')`,
      [String(claim), String(span)],
    );

    const live = await xLive(db, { now });

    assert.equal(live.read.tone, "warn");
    assert.ok(live.read.line.startsWith("0 runs · 0 posts · $0.0040"), live.read.line);
    assert.ok(live.read.line.includes("apify usage $1.5000"), live.read.line);

    assert.equal(live.trends.tone, "live");
    assert.ok(live.trends.line.includes("2 topics created"), live.trends.line);
    assert.ok(live.trends.line.includes("$0.0125"), live.trends.line);

    assert.equal(live.topics.line, "1 live · 1 retracted");
    assert.equal(live.topics.tone, "live");

    assert.equal(live.search.line, "1 topics · 25 posts · $0.0040");
    assert.equal(live.search.tone, "live");

    assert.equal(live.claims.line, "1 auto speakers · 1 claims in 24h");
    assert.equal(live.claims.tone, "live");

    assert.equal(live.records.line, "1 predictions from X speakers");
    assert.equal(live.records.tone, "live");
  });
});

test("xLive read line excludes pass='topic' from runs/posts while keeping shared spend", async () => {
  await withTestDb("topic_split", async (db) => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const t1 = new Date(now - 10 * 60_000);
    const t2 = new Date(now - 5 * 60_000);
    const t3 = new Date(now - 2 * 60_000);

    await db.query(
      `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
         ($1, 'apify/x', array['alice'], $1, 50, 0.0080, null, 'fresh'),
         ($2, 'apify/x', array['topic:t:ai'], $2, 25, 0.0040, null, 'topic'),
         ($3, 'apify/x', array[]::text[], $3, 0, 0.0000, null, 'topic')`,
      [t1, t2, t3],
    );

    const live = await xLive(db, { now });

    assert.ok(live.read.line.startsWith("1 runs · 50 posts · $0.0120 of $0.5500"), live.read.line);
    assert.equal(live.read.tone, "live");
    assert.equal(live.search.line, "1 topics · 25 posts · $0.0040");
    assert.equal(live.search.tone, "live");
  });
});

test("xLive read line does not warn when latest run error is 'stalled'", async () => {
  await withTestDb("stalled_ok", async (db) => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const t1 = new Date(now - 5 * 60_000);

    await db.query(
      `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
         ($1, 'apify/x', array['alice'], $1, 50, 0.0080, 'stalled', 'fresh')`,
      [t1],
    );

    const live = await xLive(db, { now });
    assert.equal(live.read.tone, "live");
  });
});
