import assert from "node:assert/strict";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";
import { claimContext, listClaims, parseClaimQuery } from "./claims.ts";
import { listTopics, peopleByIds, topicsByIds } from "./people.ts";
import { groupTalks, outletsOf, reminderHref } from "./posts.ts";
import { EMPTY_PREFS, parsePrefs, serializePrefs, togglePref } from "./prefs.ts";

test("prefs parse what the browser kept, drop anything malformed, and toggle ids in and out", () => {
  assert.deepEqual(parsePrefs(undefined), EMPTY_PREFS);
  assert.deepEqual(parsePrefs("not json"), EMPTY_PREFS);
  assert.deepEqual(parsePrefs(encodeURIComponent(JSON.stringify({ people: ["p:a", "p:a", 7, "bad id!"], topics: "x" }))), { people: ["p:a"], topics: [], stories: [], saved: [] });
  const followed = togglePref(EMPTY_PREFS, "people", "p:a");
  assert.deepEqual(followed.people, ["p:a"]);
  assert.deepEqual(togglePref(followed, "people", "p:a").people, [], "a second toggle unfollows");
  assert.deepEqual(parsePrefs(serializePrefs(togglePref(followed, "saved", "42"))), { people: ["p:a"], topics: [], stories: [], saved: ["42"] }, "round trip through the cookie");
});

test("a full browser list keeps old bookmarks and still allows removal", () => {
  const full = { ...EMPTY_PREFS, saved: Array.from({ length: 150 }, (_, i) => String(i)) };
  assert.deepEqual(togglePref(full, "saved", "151").saved, full.saved);
  assert.equal(togglePref(full, "saved", "1").saved.length, 149);
  const long = { ...EMPTY_PREFS, people: Array.from({ length: 34 }, (_, i) => "p:" + "a".repeat(105) + i) };
  assert.deepEqual(togglePref(long, "people", "p:" + "b".repeat(110)).people, long.people);
});

test("a reminder is an all-day calendar event on the prediction's date", () => {
  const ics = decodeURIComponent(reminderHref("2027-06-30", "Revisit", "Ads peak, by H1").split(",").slice(1).join(","));
  assert.match(ics, /DTSTART;VALUE=DATE:20270630\r\nDTEND;VALUE=DATE:20270701/);
  assert.match(ics, /DESCRIPTION:Ads peak\\, by H1/);
});

test("people feeds filter by speakers, kind, window and text before paging; topics and talks group what people said", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = "people_web_test_" + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('news', 'rss', 'https://example.com/feed', 1), ('yt', 'stream', 'https://www.youtube.com/@conf', 1);
      insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee'), ('p:bob', 'person', 'Bob Ray'), ('o:acme', 'org', 'Acme');
      insert into entities (id, type, name, meta) values ('cg:eth', 'asset', 'Ethereum', '{"coingecko_id":"ethereum"}');
      insert into episodes (id, source_id, kind, url, title, stream_session_id) values
        (1, 'news', 'article', 'https://example.com/a1', 'A1', null),
        (2, 'news', 'article', 'https://other.example/a2', 'A2', null),
        (3, 'yt', 'stream', 'https://www.youtube.com/watch?v=vid1', 'Conf stream 2026-12-01', '00000000-0000-0000-0000-000000000001');
      insert into stream_sessions (id, source_id, video_id, status) values ('00000000-0000-0000-0000-000000000001', 'yt', 'vid1', 'stopped');
      insert into videos (video_id, source_id, title, session_id) values ('vid1', 'yt', 'Ann at Conf', '00000000-0000-0000-0000-000000000001');
      insert into spans (id, episode_id, ord, text, char_start, char_end, said_at, t0) values
        (1, 1, 0, 'x', 0, 1, now() - interval '2 days', null), (2, 2, 0, 'y', 0, 1, now() - interval '2 days', null),
        (3, 3, 0, 'z', 0, 1, now() - interval '3 days', 90.4), (4, 3, 1, 'w', 0, 1, now() - interval '3 days', 30);
      insert into claims (id, statement, certainty, first_said_at, status, kind, prediction) values
        (1, 'Ann sees ETH higher', 'likely', now() - interval '1 day', 'live', null, '{"type":"price"}'),
        (2, 'Ann on Acme and ETH', 'certain', now() - interval '2 days', 'live', 'opinion', null),
        (3, 'Bob on Acme long ago', 'certain', now() - interval '60 days', 'live', 'fact', null),
        (4, 'Ann on Acme at the conference', 'certain', now() - interval '3 days', 'live', 'opinion', null),
        (5, 'Ann predicts at the conference', 'likely', now() - interval '3 days' - interval '1 minute', 'live', 'prediction', '{"type":"event"}');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
        ('entity', 'p:ann', 'voices', 'claim', '1', '{}'), ('entity', 'p:ann', 'voices', 'claim', '2', '{}'),
        ('entity', 'p:bob', 'voices', 'claim', '3', '{}'), ('entity', 'p:ann', 'voices', 'claim', '4', '{}'),
        ('entity', 'p:ann', 'voices', 'claim', '5', '{}'),
        ('claim', '1', 'about', 'entity', 'cg:eth', '{}'), ('claim', '2', 'about', 'entity', 'o:acme', '{}'),
        ('claim', '2', 'about', 'entity', 'cg:eth', '{}'), ('claim', '3', 'about', 'entity', 'o:acme', '{}'),
        ('claim', '4', 'about', 'entity', 'o:acme', '{}'),
        ('claim', '1', 'evidenced_by', 'span', '1', '{"quote":"ETH higher","attribution":"primary"}'),
        ('claim', '2', 'evidenced_by', 'span', '1', '{"quote":"Acme","attribution":"primary"}'),
        ('claim', '2', 'evidenced_by', 'span', '2', '{"quote":"Acme again","attribution":"reported"}'),
        ('claim', '3', 'evidenced_by', 'span', '2', '{"quote":"old","attribution":"primary"}'),
        ('claim', '4', 'evidenced_by', 'span', '3', '{"quote":"Acme wins","attribution":"primary"}'),
        ('claim', '5', 'evidenced_by', 'span', '4', '{"quote":"it will happen","attribution":"primary"}');
    `);
    const ids = async (q: Parameters<typeof listClaims>[0]) => (await listClaims({ db, ...q })).claims.map((c) => c.id);

    assert.deepEqual(await ids({ speakers: ["p:ann", "p:bob"] }), ["1", "2", "4", "5", "3"], "claims any followed person voices, newest first");
    assert.deepEqual(await ids({ speakers: ["p:bob"] }), ["3"]);
    assert.deepEqual(await ids({ speakers: ["p:ann"], kind: "prediction" }), ["1", "5"], "a claim filed before kinds still counts as a prediction by its prediction");
    assert.deepEqual(await ids({ kind: "opinion" }), ["2", "4"]);
    assert.deepEqual(await ids({ kind: "talk" }), ["4", "5"], "claims evidenced in a recording");
    assert.deepEqual(await ids({ speakers: ["p:bob"], days: 30 }), [], "the window drops older claims");
    assert.deepEqual(await ids({ entity: "o:acme", limit: 1, q: "long ago" }), ["3"], "text filters before the page is cut");

    assert.deepEqual(await ids({ q: "it will happen" }), ["5"], "exact words in a quote can differ from the summary");
    assert.deepEqual(await ids({ entity: "o:acme", latestByPerson: true, limit: 2 }), ["2", "3"], "a prolific speaker cannot crowd out an older speaker");
    assert.equal((await listClaims({ db, sort: "reported", limit: 1 })).claims[0].id, "1", "two reports from the same outlet do not break a tie");
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta)
      values ('claim', '2', 'evidenced_by', 'span', '3', '{"quote":"another outlet","attribution":"reported"}')`);
    const first = await listClaims({ db, sort: "reported", limit: 1 });
    assert.deepEqual(first.claims.map((c) => c.id), ["2"], "the claim covered by two different outlets leads");
    const seen = [...first.claims.map((c) => c.id)];
    for (let cursor = first.next_cursor; cursor; ) {
      const page = await listClaims({ db, sort: "reported", limit: 2, cursor });
      seen.push(...page.claims.map((c) => c.id));
      cursor = page.next_cursor;
    }
    assert.deepEqual(seen, ["2", "1", "4", "5", "3"], "most reported pages through every claim once");

    await db.query("delete from edges where src_kind = 'claim' and src_id = '2' and rel = 'evidenced_by' and dst_id = '3'");
    const query = parseClaimQuery(new URLSearchParams("speaker=p:ann&speaker=p:bob&kind=talk&sort=reported&days=7&q=%20conf%20"));
    assert.deepEqual({ ...query, cursor: undefined }, { cursor: undefined, limit: undefined, source: null, q: "conf", speakers: ["p:ann", "p:bob"], entity: null, kind: "talk", days: 7, sort: "reported" });
    assert.equal(parseClaimQuery(new URLSearchParams("kind=metric")).kind, null, "an unknown kind is ignored");

    assert.deepEqual(await ids({ entity: "o:acme", excludeSpeaker: "p:ann" }), ["3"]);
    const context = await claimContext(["2", "5"], db);
    assert.equal(context.get("2")?.outlet, "News");
    assert.equal(context.get("2")?.topic, "Acme");
    assert.equal(context.get("5")?.topic, null);
    const opinion = (await listClaims({ db, speakers: ["p:ann"], kind: "opinion" })).claims.find((c) => c.id === "2")!;
    assert.deepEqual(outletsOf(opinion).map((o) => o.name), ["News"], "two reports from one source fold into one outlet");
    const talkClaims = (await listClaims({ db, kind: "talk" })).claims;
    assert.equal(talkClaims[0].evidence[0].t0, 90.4);
    const talks = groupTalks(talkClaims);
    assert.equal(talks.length, 1);
    assert.equal(talks[0].title, "Ann at Conf", "a recorded talk carries its video title");
    assert.deepEqual(talks[0].quotes.map((q) => [q.claim.id, q.clock, q.url]), [
      ["5", "00:30", "https://www.youtube.com/watch?v=vid1&t=30"],
      ["4", "01:30", "https://www.youtube.com/watch?v=vid1&t=90"],
    ], "quotes in recording order, each opening at its moment");

    const topics = await listTopics({}, db);
    assert.deepEqual((await listTopics({ limit: 1, offset: 1 }, db)).map(t => t.id), [topics[1].id]);
    assert.deepEqual(topics.map((t) => [t.id, t.people, t.claims]), [["o:acme", 2, 3], ["cg:eth", 1, 2]], "people are not topics; ranked by people, then claims");
    assert.deepEqual(topics[0].voices.map((v) => v.id), ["p:ann", "p:bob"], "the latest voices first");
    assert.deepEqual((await listTopics({ days: 30 }, db)).map((t) => [t.id, t.people]), [["cg:eth", 1], ["o:acme", 1]], "Bob's old claim falls out; a tie goes to the newest");
    assert.deepEqual((await listTopics({ relatedTo: "cg:eth" }, db)).map((t) => t.id), ["o:acme"], "named in the same claims");
    assert.deepEqual((await listTopics({ ids: ["cg:eth"] }, db)).map((t) => t.id), ["cg:eth"]);
    assert.deepEqual((await listTopics({ q: "eth" }, db)).map((t) => t.id), ["cg:eth"]);
    assert.deepEqual((await peopleByIds(["p:bob", "o:acme", "p:ann"], db)).map((p) => p.id), ["p:bob", "p:ann"], "followed order kept; non-people drop out");
    assert.deepEqual(await topicsByIds(["cg:eth", "p:ann", "nope", "o:acme"], db), [{ id: "cg:eth", name: "Ethereum" }, { id: "o:acme", name: "Acme" }], "tracked order kept; people and unknown ids drop out");
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
