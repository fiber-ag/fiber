import assert from "node:assert/strict";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";
import { activityOf, followedStories, getStory, listStories, parseStoryList, storyListHref } from "./stories.ts";
import { peekOf } from "./story-tabs.ts";

const TRENDING = { list: "trending" } as const;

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
    const [row] = (await listStories(TRENDING, db)).stories;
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
    const [withLogo] = (await listStories(TRENDING, db)).stories;
    assert.deepEqual(withLogo.moves, [{
      target: "coin:solana", label: "Solana", pct_move: 10, benchmark: "bitcoin", benchmark_pct: 2,
      entity: { id: "cg:solana", name: "Solana", image: "https://img/sol.png" },
    }]);
  }));

test("an aggregator feed counts each outlet, and a span that relays an earlier report adds none", () =>
  withDb(async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('coingecko-news', 'rss', 'https://cg.example/feed', 1)`);
    await story(db, 1, "Hylo");
    for (const [id, url] of [[1, "https://www.panewslab.com/a"], [2, "https://lookonchain.com/b"], [3, "https://defiprime.com/c"]] as const) {
      await claim(db, id, 1, "coingecko-news", 1);
      await db.query(`update episodes set url = $2 where id = $1`, [id, url]);
    }
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('span', '3', 're_report_of', 'span', '1')`);
    const [row] = (await listStories(TRENDING, db)).stories;
    assert.equal(row.sources, 2);
    assert.deepEqual(row.today, { sources: 2, claims: 3 });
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
    assert.deepEqual((await listStories(TRENDING, db)).stories, []);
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

test("getStory keeps a brief line citing a live claim filed elsewhere, and hands that claim over for the line's peek", () =>
  withDb(async (db) => {
    await story(db, 1, "S");
    await story(db, 2, "Elsewhere");
    await claim(db, 1, 1, "s-a", 1);
    await claim(db, 10, 2, "s-b", 1);
    await claim(db, 11, 2, "s-b", 1, "retracted");
    const body = {
      headline: "H",
      timeline: [{ date: "2026-12-09", text: "from another story", claims: ["10"] }, { date: "2026-12-09", text: "gone", claims: ["11"] }],
      views: [], open_questions: [{ text: "both", claims: ["1", "10"] }],
    };
    await db.query(`insert into story_briefs (story_id, version, body, claim_count) values (1, 1, $1, 1)`, [body]);
    const got = (await getStory("1", db))!;
    assert.deepEqual(got.brief!.timeline.map((t) => t.text), ["from another story"]);
    assert.deepEqual(got.cited.map((c) => c.id), ["10"], "only the live claims the story does not already hold");
    assert.deepEqual(got.claims.map((c) => c.id), ["1"], "the story's own tabs are unchanged");
    const byId = new Map([...got.claims, ...got.cited].map((c) => [c.id, c]));
    const peek = peekOf(got.brief!.open_questions[0].claims, byId)!;
    assert.deepEqual(peek.sources.map((s) => [s.url, s.quote]), [["https://s-a.example/1", "q"], ["https://s-b.example/10", "q"]]);
    assert.deepEqual(peek.claims.map((c) => c.id), ["1", "10"]);
  }));

test("getStory charts each move from the USD prices cached for it between the story opening and the move's computing", () =>
  withDb(async (db) => {
    const t0 = Date.parse("2026-12-06T09:26:08Z");
    const t1 = Date.parse("2026-12-12T07:17:50.704Z");
    const H = 3_600_000;
    const s0 = Math.floor(t0 / 1000);
    const pool = "2ngTuP7xA581dqX9uJkGRqxmKuehY3k4SDfPebeoRG2J";
    const mint = "XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ";
    await db.query(`insert into stories (id, title, status, opened_at, last_claim_at) values (1, 'Hashprice', 'open', $1, $2)`, [new Date(t0), new Date(t1)]);
    await claim(db, 1, 1, "s-a", 1);
    await db.query(`insert into entities (id, type, name, meta) values ('cg:microstrategy-xstock', 'asset', 'MicroStrategy xStock', $1)`,
      [{ coingecko_id: "microstrategy-xstock", platforms: { solana: mint }, solana_pool: pool }]);
    await db.query(
      `insert into story_moves (story_id, target, start_price, end_price, pct_move, benchmark, benchmark_pct, data_source, label, computed_at) values
         (1, 'coin:bitcoin', 43935.2, 47558.7, 8.25, 'ethereum', 4.63, 'coins', null, $1),
         (1, 'coin:microstrategy-xstock', 59.13, 62.43, 5.57, 'solana', -2.07, $2, 'MSTR via tokenized stock', $1),
         (1, 'coin:dogecoin', 0.1, 0.11, 10, 'bitcoin', 1, 'coins', null, $1)`,
      [new Date(t1), `onchain:${pool}`]);
    const cache = (key: string, payload: unknown) => db.query(`insert into coingecko_cache (cache_key, payload) values ($1, $2)`, [key, JSON.stringify(payload)]);
    // The shapes the move jobs and the entity charts cache: market_chart prices as [ms, price], GeckoTerminal candles as [s, o, h, l, c, v].
    await cache(`/coins/bitcoin/market_chart/range?vs_currency=usd&from=${s0 - 7200}&to=${s0 + 200 * 3600}`,
      { prices: [[t0 - H, 100], [t0 + H, 101], [t0 + 5 * H, 102], [t1 + H, 999]], market_caps: [], total_volumes: [] });
    await cache("/coins/bitcoin/market_chart?vs_currency=usd&days=30", { prices: [[t0 + 5 * H, 102], [t0 + 48 * H, 110], [t1 - H, 120], [t1 - 2 * H, "bad"], "junk"] });
    await cache("/coins/bitcoin/market_chart?vs_currency=eur&days=30", { prices: [[t0 + 10 * H, 5]] });
    await cache("/coins/bitcoin-cash/market_chart?vs_currency=usd&days=30", { prices: [[t0 + 20 * H, 7]] });
    const candles = (token: string, rows: number[][]) =>
      cache(`/onchain/networks/solana/pools/${pool}/ohlcv/hour?currency=usd&token=${token}&before_timestamp=${s0 + 30 * 3600}&limit=30`, { data: { attributes: { ohlcv_list: rows } } });
    await candles(mint, [[s0 + 5 * 3600, 60.5, 61.2, 60.1, 61, 900], [s0 + 3600, 59.9, 60.2, 59.5, 60, 1200], [s0 - 7200, 59, 59, 59, 59, 10]]);
    await candles("So11111111111111111111111111111111111111112", [[s0 + 3600, 1, 1, 1, 1, 1]]);

    const moves = new Map((await getStory("1", db))!.moves.map((m) => [m.target, m]));
    const btc = moves.get("coin:bitcoin")!.series!;
    assert.deepEqual([btc.from, btc.to], [t0, t1], "the window runs from the story opening to the move's computing");
    assert.deepEqual(btc.points, [
      { at: t0, price: 43935.2 },
      { at: t0 + H, price: 101 }, { at: t0 + 5 * H, price: 102 }, { at: t0 + 48 * H, price: 110 }, { at: t1 - H, price: 120 },
      { at: t1, price: 47558.7 },
    ], "oldest first, once per moment, only inside the window, USD and this coin only");
    assert.deepEqual(moves.get("coin:microstrategy-xstock")!.series!.points, [
      { at: t0, price: 59.13 },
      { at: (s0 + 2 * 3600) * 1000, price: 60 }, { at: (s0 + 6 * 3600) * 1000, price: 61 },
      { at: t1, price: 62.43 },
    ], "a candle's close at the end of its hour, for the asset's own mint");
    assert.deepEqual(moves.get("coin:dogecoin")!.series!.points, [], "nothing cached: no points, and none made up");
    assert.equal(moves.get("coin:bitcoin")!.pct_move, 8.25, "the change shown stays the measured move");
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
    const rows = (await listStories(TRENDING, db)).stories;
    assert.ok(rows[1].heat > rows[0].heat, "the cooling story has more heat, so only the state can put the other first");
    assert.deepEqual(rows.map((s) => s.title), ["Cooler but heating", "Hotter but cooling"]);
  }));

test("a list comes from its URL value, Trending by default", () => {
  assert.equal(parseStoryList("following"), "following");
  assert.equal(parseStoryList("all"), "all");
  assert.equal(parseStoryList(null), "trending");
  assert.equal(parseStoryList("discover"), "trending");
  assert.equal(storyListHref("trending", "2026-12-10T10:00:00Z|4"), "/topics?list=trending", "Trending has one page");
  assert.equal(storyListHref("all"), "/topics?list=all");
  assert.equal(parseStoryList(new URL(`http://x${storyListHref("following", "2026-12-10T10:00:00.5Z|4")}`).searchParams.get("list")), "following");
  assert.equal(new URL(`http://x${storyListHref("following", "2026-12-10T10:00:00.5Z|4")}`).searchParams.get("after"), "2026-12-10T10:00:00.5Z|4");
});

const ent = (db: ReturnType<typeof makePool>, id: string, type: string, name: string) =>
  db.query(`insert into entities (id, type, name) values ($1, $2, $3)`, [id, type, name]);
const about = (db: ReturnType<typeof makePool>, claimId: number, entity: string, retracted = false) =>
  db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, retracted_at) values ('claim', $1, 'about', 'entity', $2, $3)`,
    [String(claimId), entity, retracted ? new Date() : null]);
const voices = (db: ReturnType<typeof makePool>, claimId: number, entity: string) =>
  db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('entity', $1, 'voices', 'claim', $2)`, [entity, String(claimId)]);
const titles = (page: { stories: { title: string }[] }) => page.stories.map((s) => s.title);

test("All pages through every story past Trending's 15, quiet, thin and closed ones included, newest activity first", () =>
  withDb(async (db) => {
    let n = 100;
    for (let i = 1; i <= 16; i++) {
      await story(db, i, `Busy ${i}`);
      for (const src of ["s-a", "s-b", "s-a"]) await claim(db, n++, i, src, i);
    }
    await story(db, 20, "Quiet and thin");
    await claim(db, 20, 20, "s-a", 50);
    await story(db, 21, "Closed", "closed");
    await claim(db, 21, 21, "s-b", 100);
    await story(db, 22, "Merged away", "merged", 1);
    await story(db, 23, "Only retracted");
    await claim(db, 23, 23, "s-a", 1, "retracted");

    assert.equal((await listStories(TRENDING, db)).stories.length, 15);
    const all = await listStories({ list: "all" }, db);
    assert.deepEqual(titles(all), [...Array.from({ length: 16 }, (_, i) => `Busy ${i + 1}`), "Quiet and thin", "Closed"]);
    assert.equal(all.next, null);

    const first = await listStories({ list: "all", limit: 17 }, db);
    assert.equal(first.stories.length, 17);
    const rest = await listStories({ list: "all", limit: 17, cursor: first.next }, db);
    assert.deepEqual(titles(rest), ["Closed"], "the next page starts after the last one shown");
    assert.equal(rest.next, null);
    assert.equal(titles(await listStories({ list: "all", limit: 17, cursor: "garbage" }, db))[0], "Busy 1", "a bad cursor starts from the top");

    await db.query(`insert into story_briefs (story_id, version, body, claim_count) values (21, 1, '{"headline":"Regulators circle","timeline":[],"views":[],"open_questions":[]}', 1)`);
    assert.deepEqual(titles(await listStories({ list: "all", q: "regulators" }, db)), ["Closed"], "q matches the headline");
    assert.deepEqual(titles(await listStories({ list: "all", q: "quiet" }, db)), ["Quiet and thin"], "q matches the title");
  }));

test("rows carry what the story is about and the people who voiced it", () =>
  withDb(async (db) => {
    await ent(db, "cg:sol", "asset", "Solana");
    await ent(db, "o:acme", "org", "Acme");
    await ent(db, "p:ann", "person", "Ann Lee");
    await ent(db, "p:bob", "person", "Bob Ray");
    await story(db, 1, "S");
    for (const id of [1, 2, 3]) await claim(db, id, 1, id === 3 ? "s-b" : "s-a", id);
    await about(db, 1, "cg:sol");
    await about(db, 2, "cg:sol");
    await about(db, 3, "o:acme");
    await about(db, 3, "p:bob");
    await voices(db, 1, "p:ann");
    await voices(db, 2, "p:ann");
    await voices(db, 3, "p:bob");
    await voices(db, 3, "o:acme");
    const [row] = (await listStories(TRENDING, db)).stories;
    assert.deepEqual(row.tags.map((t) => t.name), ["Solana", "Acme"], "most claims first; a person is a voice, not a tag");
    assert.deepEqual(row.voices.map((v) => v.name), ["Ann Lee", "Bob Ray"], "people only, most claims first");
    assert.equal(row.people, 2);
    assert.equal(row.reason, null, "only Following says why");
  }));

test("Following holds followed stories and stories about tracked topics, once each, with why", () =>
  withDb(async (db) => {
    await ent(db, "cg:sol", "asset", "Solana");
    await ent(db, "cg:eth", "asset", "Ethereum");
    await ent(db, "o:acme", "org", "Acme");
    await ent(db, "o:acme-old", "org", "Acme Inc");
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('entity', 'o:acme-old', 'alias_of', 'entity', 'o:acme')`);
    const filed = async (s: number, c: number, entity: string | null, hoursAgo: number, status = "live") => {
      await claim(db, c, s, "s-a", hoursAgo, status);
      if (entity) await about(db, c, entity);
    };
    await story(db, 1, "Followed only");
    await filed(1, 1, "cg:eth", 1);
    await story(db, 2, "About Solana");
    await filed(2, 2, "cg:sol", 2);
    await story(db, 3, "Followed and about Solana");
    await filed(3, 3, "cg:sol", 3);
    await story(db, 4, "About Acme");
    await filed(4, 4, "o:acme", 4);
    await story(db, 6, "Survivor");
    await filed(6, 6, null, 6);
    await story(db, 5, "Merged into survivor", "merged", 6);
    await story(db, 7, "Untracked");
    await filed(7, 7, "cg:eth", 7);
    await story(db, 8, "Retracted about");
    await claim(db, 8, 8, "s-a", 8);
    await about(db, 8, "cg:sol", true);
    await story(db, 9, "About Solana, claim retracted");
    await filed(9, 9, "cg:sol", 9, "retracted");

    const prefs = { stories: ["1", "3", "5", "404"], topics: ["cg:sol", "o:acme-old"] };
    const page = await listStories({ list: "following", ...prefs }, db);
    assert.deepEqual(titles(page), ["Followed only", "About Solana", "Followed and about Solana", "About Acme", "Survivor"]);
    const why = Object.fromEntries(page.stories.map((s) => [s.title, [s.reason!.followed, s.reason!.about.map((t) => t.name)]]));
    assert.deepEqual(why, {
      "Followed only": [true, []],
      "About Solana": [false, ["Solana"]],
      "Followed and about Solana": [true, ["Solana"]],
      "About Acme": [false, ["Acme"]],
      Survivor: [true, []],
    }, "a tracked alias matches what it was merged into; a followed merged story is its survivor");

    await story(db, 10, "Filed after tracking");
    await filed(10, 10, "cg:sol", 0);
    assert.equal(titles(await listStories({ list: "following", ...prefs }, db))[0], "Filed after tracking");

    const twoByTwo = await listStories({ list: "following", ...prefs, limit: 2 }, db);
    assert.equal(twoByTwo.stories.length, 2);
    assert.deepEqual(titles(await listStories({ list: "following", ...prefs, limit: 2, cursor: twoByTwo.next }, db)), ["About Solana", "Followed and about Solana"]);

    assert.deepEqual(await listStories({ list: "following", stories: [], topics: [] }, db), { stories: [], next: null });
    assert.deepEqual(await followedStories(["5", "6", "404", "x"], db), [{ id: "6", title: "Survivor", from: ["5", "6"] }],
      "both ids land on the survivor once, so unfollowing it can take both");
  }));
