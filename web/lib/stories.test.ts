import assert from "node:assert/strict";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";
import { activityOf, getStory, listStories } from "./stories.ts";

async function withDb(fn: (db: ReturnType<typeof makePool>) => Promise<void>) {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = "stories_web_test_" + process.pid + "_" + Math.floor(Math.random() * 1e6);
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema},public`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-a', 'rss', 'https://a.example/feed', 1), ('s-b', 'rss', 'https://b.example/feed', 1);
    `);
    await fn(db);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}

/** A live claim filed into `story`, evidenced by one span of `source`, said `hoursAgo` hours ago. */
async function claim(db: ReturnType<typeof makePool>, id: number, story: number, source: string, hoursAgo: number, status = "live") {
  await db.query(`insert into episodes (id, source_id, kind, url, title) values ($1, $2, 'article', $3, 'T')`, [id, source, `https://${source}.example/${id}`]);
  await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values ($1, $1, 0, 'x', 0, 1, now())`, [id]);
  await db.query(
    `insert into claims (id, statement, certainty, first_said_at, status) values ($1, $2, 'likely', now() - make_interval(hours => $3), $4)`,
    [id, `claim ${id}`, hoursAgo, status]);
  await db.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
       ('claim', $1, 'evidenced_by', 'span', $1, '{"quote":"q","attribution":"primary"}'),
       ('claim', $1, 'in_story', 'story', $2, '{}')`, [String(id), String(story)]);
}

const story = (db: ReturnType<typeof makePool>, id: number, title: string, status = "open", mergedInto: number | null = null) =>
  db.query(`insert into stories (id, title, status, merged_into, opened_at, last_claim_at) values ($1, $2, $3, $4, now() - interval '2 days', now())`, [id, title, status, mergedInto]);

test("heat uses distinct sources and live claims in 24h", () =>
  withDb(async (db) => {
    await story(db, 1, "Hot");
    await claim(db, 1, 1, "s-a", 1);
    await claim(db, 2, 1, "s-a", 2);
    await claim(db, 3, 1, "s-b", 3);
    await claim(db, 4, 1, "s-b", 30);
    await db.query(`insert into story_briefs (story_id, version, body, claim_count) values (1, 1, '{"headline":"old","timeline":[],"views":[],"open_questions":[]}', 3), (1, 2, '{"headline":"Latest","timeline":[],"views":[],"open_questions":[]}', 4)`);
    await db.query(`insert into story_moves (story_id, target, start_price, end_price, pct_move, benchmark, benchmark_pct, data_source, label) values (1, 'coin:solana', 1, 1.1, 10, 'bitcoin', 2, 'coins', 'Solana')`);
    const [row] = await listStories(db);
    assert.equal(row.claims, 4);
    assert.equal(row.sources, 2);
    assert.ok(Math.abs(row.heat - 2 * Math.log(4)) < 1e-9);
    assert.ok(Math.abs(row.heat_prev - 1 * Math.log(2)) < 1e-9, "the claim 30h ago is in the prior window");
    assert.equal(row.day, 3);
    assert.equal(row.headline, "Latest", "the highest brief version");
    assert.deepEqual(row.today, { sources: 2, claims: 3 });
    assert.deepEqual(row.yesterday, { sources: 1, claims: 1 });
    assert.deepEqual(row.daily, [0, 0, 0, 0, 0, 1, 3], "oldest first; the claim 30h ago lands one day back");
    await db.query(`insert into entities (id, type, name, meta) values ('cg:solana', 'asset', 'Solana', '{"image": "https://img/sol.png"}')`);
    const [withLogo] = await listStories(db);
    assert.deepEqual(withLogo.moves, [{
      target: "coin:solana", label: "Solana", pct_move: 10, benchmark: "bitcoin", benchmark_pct: 2,
      entity: { id: "cg:solana", name: "Solana", image: "https://img/sol.png" },
    }]);
  }));

test("stories under 3 claims or 1 source are hidden", () =>
  withDb(async (db) => {
    await story(db, 1, "Two claims");
    await claim(db, 1, 1, "s-a", 1);
    await claim(db, 2, 1, "s-b", 1);
    await story(db, 2, "One source");
    await claim(db, 3, 2, "s-a", 1);
    await claim(db, 4, 2, "s-a", 1);
    await claim(db, 5, 2, "s-a", 1);
    await story(db, 3, "Retracted third", "open");
    await claim(db, 6, 3, "s-a", 1);
    await claim(db, 7, 3, "s-b", 1);
    await claim(db, 8, 3, "s-b", 1, "retracted");
    await story(db, 4, "Closed", "closed");
    for (const [id, src] of [[9, "s-a"], [10, "s-b"], [11, "s-a"]] as const) await claim(db, id, 4, src, 1);
    assert.deepEqual(await listStories(db), []);
  }));

test("getStory hides a brief item whose claims are all retracted", () =>
  withDb(async (db) => {
    await story(db, 1, "S");
    await claim(db, 1, 1, "s-a", 1);
    await claim(db, 2, 1, "s-b", 1);
    await claim(db, 3, 1, "s-b", 1, "retracted");
    const body = {
      headline: "H",
      timeline: [
        { date: "2026-12-09", text: "gone", claims: ["3"] },
        { date: "2026-12-09", text: "kept", claims: ["1", "3"] },
      ],
      views: [{ stance: "bullish", text: "gone view", claims: ["3"] }, { stance: "bearish", text: "kept view", claims: ["2"] }],
      open_questions: [{ text: "gone q", claims: ["3"] }],
    };
    await db.query(`insert into story_briefs (story_id, version, body, claim_count) values (1, 1, $1, 3)`, [body]);
    const got = await getStory("1", db);
    assert.deepEqual(got!.brief!.timeline.map((t) => t.text), ["kept"]);
    assert.deepEqual(got!.brief!.views.map((v) => v.text), ["kept view"]);
    assert.deepEqual(got!.brief!.open_questions, []);
    assert.deepEqual(got!.claims.map((c) => c.id).sort(), ["1", "2"], "a retracted claim is not listed");
    assert.equal(got!.story.claims, 2);
  }));

test("getStory of a merged story returns the survivor", () =>
  withDb(async (db) => {
    await story(db, 1, "Survivor");
    await claim(db, 1, 1, "s-a", 1);
    await story(db, 2, "Gone", "merged", 1);
    const got = await getStory("2", db);
    assert.equal(got!.story.id, "1");
    assert.equal(got!.brief, null);
    assert.equal(await getStory("99", db), null);
    assert.equal(await getStory("x", db), null);
  }));

test("activity names the momentum with a steady band around the day before", () => {
  const base = { heat: 5, heat_prev: 5, today: { sources: 2, claims: 3 }, day: 4 };
  assert.equal(activityOf({ ...base, today: { sources: 0, claims: 0 } }), "quiet");
  assert.equal(activityOf({ ...base, day: 1 }), "new");
  assert.equal(activityOf({ ...base, heat: 7 }), "heating");
  assert.equal(activityOf({ ...base, heat: 3 }), "cooling");
  assert.equal(activityOf({ ...base, heat: 5.5 }), "steady");
  assert.equal(activityOf({ heat: 0.7, heat_prev: 0, today: { sources: 1, claims: 1 }, day: 4 }), "steady", "one lone report is not heating");
});

test("heating stories lead the list, then by heat", () =>
  withDb(async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) select 's-' || i, 'rss', 'https://' || i || '.example/feed', 1 from generate_series(1, 9) i`);
    await story(db, 1, "Hotter but cooling");
    for (let i = 1; i <= 6; i++) await claim(db, i, 1, `s-${i}`, 30);
    for (let i = 7; i <= 9; i++) await claim(db, i, 1, `s-${i}`, 1);
    await story(db, 2, "Cooler but heating");
    for (const [id, src, h] of [[10, "s-a", 1], [11, "s-b", 2], [12, "s-a", 40]] as const) await claim(db, id, 2, src, h);
    const rows = await listStories(db);
    assert.ok(rows[1].heat > rows[0].heat, "the cooling story has more heat, so only the state can put the other first");
    assert.deepEqual(rows.map((s) => s.title), ["Cooler but heating", "Hotter but cooling"]);
  }));
