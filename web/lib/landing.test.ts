import assert from "node:assert/strict";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";
import {
  activityWindows, countAxis, GENERIC_USES, landingOf, mostDiscussed, pickImages, pickPerspectives, tagFilters, withTag,
  type ImageCandidate, type VoicedClaim,
} from "./landing.ts";
import { landingStories } from "./landing-data.ts";
import { listStories, type StoryRowView } from "./stories.ts";

const img = (url: string, uses = 1, claims = 1): ImageCandidate => ({ url, uses, claims });

test("pictures: a story's own picture first, generic and non-web ones never", () => {
  const picked = pickImages(["1"], new Map([["1", [
    img("https://upload.lookonchain.com/banner.png", 417, 9),
    img("https://cdn.example/shared.jpg", 2, 5),
    img("javascript:alert(1)"),
    img("https://cdn.example/own.jpg", 1, 1),
    img("https://cdn.example/stock.jpg", GENERIC_USES, 3),
  ]]]));
  assert.deepEqual(picked.get("1"), ["https://cdn.example/own.jpg", "https://cdn.example/shared.jpg"]);
});

test("pictures: no picture lands on two stories, the earlier story keeps it, and a story with none gets none", () => {
  const shared = img("https://cdn.example/same.jpg", 2);
  const picked = pickImages(["1", "2", "3"], new Map([
    ["1", [shared]],
    ["2", [shared, img("https://cdn.example/two.jpg", 3)]],
  ]));
  assert.deepEqual(picked.get("1"), ["https://cdn.example/same.jpg"]);
  assert.deepEqual(picked.get("2"), ["https://cdn.example/two.jpg"]);
  assert.deepEqual(picked.get("3"), []);
});

test("pictures: at most three per story, fallbacks included", () => {
  const many = Array.from({ length: 6 }, (_, i) => img(`https://cdn.example/${i}.jpg`));
  assert.equal(pickImages(["1"], new Map([["1", many]])).get("1")!.length, 3);
});

const said = (person: string, claim: string, at: string, voices = 1, statement = `${person} says ${claim}`): VoicedClaim => ({
  person: { id: `p:${person}`, name: person, image: null },
  claim: { id: claim, statement, at },
  voices,
});

test("perspectives: two people, the most-heard first, each with their latest claim", () => {
  const picked = pickPerspectives([
    said("Ann", "1", "2026-12-10T00:00:00.000000Z"),
    said("Bob", "2", "2026-12-11T00:00:00.000000Z"),
    said("Ann", "3", "2026-12-12T00:00:00.000000Z"),
    said("Cy", "4", "2026-12-12T01:00:00.000000Z"),
  ]);
  assert.deepEqual(picked.map((p) => [p.person.name, p.claim.id]), [["Ann", "3"], ["Cy", "4"]]);
});

test("perspectives: a claim two people voice is shown under neither, so no one is credited with another's words", () => {
  const picked = pickPerspectives([
    said("Ki", "5120", "2026-12-05T00:00:00.000000Z", 2, "mononaut says the moved reward matches another miner"),
    said("mononaut", "5120", "2026-12-05T00:00:00.000000Z", 2, "mononaut says the moved reward matches another miner"),
    said("Ki", "4348", "2026-12-01T00:00:00.000000Z"),
  ]);
  assert.deepEqual(picked.map((p) => [p.person.name, p.claim.id]), [["Ki", "4348"]]);
  assert.deepEqual(pickPerspectives([]), [], "a story nobody named voiced has no perspectives");
});

type Row = Pick<StoryRowView, "id" | "today" | "daily" | "tags">;
const row = (id: string, today: number, daily: number[], tags: string[] = [], sources = 1): Row => ({
  id, today: { claims: today, sources }, daily, tags: tags.map((t) => ({ id: `t:${t}`, name: t, type: "topic", image: null })),
});

test("most discussed: by claims in 24h, then sources, then the week; a story quiet all week drops out", () => {
  const ranked = mostDiscussed([
    row("a", 2, [0, 0, 0, 0, 0, 0, 2]),
    row("b", 5, [0, 0, 0, 0, 0, 1, 5]),
    row("c", 2, [0, 0, 0, 0, 0, 0, 2], [], 3),
    row("quiet", 0, [0, 0, 0, 0, 0, 0, 0]),
    row("week", 0, [4, 0, 0, 0, 0, 0, 0]),
  ]);
  assert.deepEqual(ranked.map((s) => s.id), ["b", "c", "a", "week"]);
});

test("filters: every tag matches a story; shared tags first, then tags a story leads with", () => {
  const stories = [row("1", 1, [1], ["Bitcoin", "SEC"]), row("2", 1, [1], ["NVIDIA", "Bitcoin"]), row("3", 1, [1], ["Zcash", "Arkham"])];
  const filters = tagFilters(stories);
  assert.deepEqual(filters.map((f) => [f.name, f.count]), [["Bitcoin", 2], ["NVIDIA", 1], ["Zcash", 1], ["Arkham", 1], ["SEC", 1]]);
  for (const f of filters) assert.equal(withTag(stories, f.id).length, f.count, `${f.name} is not a dead tab`);
  assert.equal(withTag(stories, null).length, 3, "clearing the filter shows every story");
  assert.deepEqual(tagFilters([row("1", 1, [1])]), [], "untagged stories offer no filter");
});

test("landing: the lead stories leave the grid, the grid's filters cover only the grid, the rail ranks everything", () => {
  const stories = [
    row("lead", 1, [1], ["Solana"]),
    row("b", 9, [9], ["Bitcoin"]),
    row("c", 3, [3], ["Bitcoin"]),
    row("d", 1, [1], ["Ether"]),
  ];
  const l = landingOf(stories, 1);
  assert.deepEqual(l.featured.map((s) => s.id), ["lead"]);
  assert.deepEqual(l.grid.map((s) => s.id), ["b", "c", "d"]);
  assert.deepEqual(l.filters.map((f) => f.name), ["Bitcoin", "Ether"], "Solana is only on the lead, so it filters nothing below");
  assert.deepEqual(l.ranked.map((s) => s.id), ["b", "c", "lead", "d"]);
  const sparse = landingOf([row("only", 0, [0])]);
  assert.deepEqual([sparse.featured.length, sparse.grid.length, sparse.ranked.length, sparse.filters.length], [1, 0, 0, 0]);
});

test("activity: seven 24h windows ending at the read time, and a whole-number axis that holds the peak", () => {
  const asOf = Date.UTC(2026, 11, 12, 15);
  const w = activityWindows([3, 1, 0, 0, 11, 0, 5], asOf);
  assert.equal(w.length, 7);
  assert.deepEqual([w[6].from, w[6].to, w[6].n], [asOf - 86_400_000, asOf, 5], "the last point is the last 24h");
  assert.equal(w[0].from, asOf - 7 * 86_400_000);
  for (const values of [[0, 0, 0], [1], [3], [7], [11], [12], [40], [999]]) {
    const { top, ticks } = countAxis(values);
    assert.ok(top >= Math.max(...values) && top >= 1, `top ${top} holds ${values}`);
    assert.equal(ticks[0], 0);
    assert.equal(ticks[ticks.length - 1], top);
    assert.ok(ticks.length <= 5 && ticks.every(Number.isInteger), `ticks ${ticks}`);
  }
});

async function withDb(fn: (db: ReturnType<typeof makePool>) => Promise<void>) {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = "landing_web_test_" + process.pid + "_" + Math.floor(Math.random() * 1e6);
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema},public`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`insert into sources (id, kind, url, tier) values ('s-a', 'rss', 'https://a.example/feed', 1), ('s-b', 'rss', 'https://b.example/feed', 1)`);
    await fn(db);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}

test("landing stories: pictures and people come from live claims still filed in the story", () =>
  withDb(async (db) => {
    await db.query(`insert into stories (id, title, status, opened_at, last_claim_at) values (1, 'Lead', 'open', now() - interval '2 days', now())`);
    await db.query(`insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee'), ('p:bob', 'person', 'Bob Ray'), ('p:cy', 'person', 'Cy Doe')`);
    const filed = async (id: number, source: string, image: string | null, opts: { status?: string; retracted?: boolean } = {}) => {
      await db.query(`insert into items (id, source_id, url, title, body, triage, image_url) values ($1, $2, $3, 'T', 'b', 'in', $4)`,
        [`i${id}`, source, `https://${source}.example/${id}`, image]);
      await db.query(`insert into episodes (id, source_id, kind, url, title) values ($1, $2, 'article', $3, 'T')`, [id, source, `https://${source}.example/${id}`]);
      await db.query(`insert into episode_items (episode_id, item_id) values ($1, $2)`, [id, `i${id}`]);
      await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values ($1, $1, 0, 'x', 0, 1, now())`, [id]);
      await db.query(`insert into claims (id, statement, certainty, first_said_at, status) values ($1, $2, 'likely', now() - make_interval(hours => $3), $4)`,
        [id, `claim ${id}`, id, opts.status ?? "live"]);
      await db.query(
        `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, retracted_at) values
           ('claim', $1, 'evidenced_by', 'span', $1, '{"quote":"q","attribution":"primary"}', null),
           ('claim', $1, 'in_story', 'story', '1', '{}', $2)`, [String(id), opts.retracted ? new Date() : null]);
    };
    const voice = (claim: number, person: string) =>
      db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('entity', $1, 'voices', 'claim', $2)`, [person, String(claim)]);
    await filed(1, "s-a", "https://a.example/one.jpg");
    await filed(2, "s-b", "https://b.example/two.jpg");
    await filed(3, "s-a", "https://a.example/gone.jpg", { retracted: true });
    await filed(4, "s-b", "https://b.example/dead.jpg", { status: "retracted" });
    await voice(1, "p:ann");
    await voice(2, "p:bob");
    await voice(3, "p:cy");
    await voice(4, "p:cy");
    const { stories } = await listStories({ list: "all" }, db);
    const [s] = await landingStories(stories, db);
    assert.deepEqual([...s.images].sort(), ["https://a.example/one.jpg", "https://b.example/two.jpg"]);
    assert.deepEqual(s.perspectives.map((p) => [p.person.name, p.claim.id, p.claim.statement]).sort(),
      [["Ann Lee", "1", "claim 1"], ["Bob Ray", "2", "claim 2"]], "Cy's claims left the story or were retracted");
    assert.deepEqual(await landingStories([], db), []);
  }));
