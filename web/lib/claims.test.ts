import assert from "node:assert/strict";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";
import { getClaim, listClaims, listVoices } from "./claims.ts";
import { loadAssets, recommendations, SOL_MINT } from "./market-assets.ts";
import { claimSeries } from "./move-series.ts";
import { memoryGraph } from "./memory-graph.ts";

test("listClaims shapes claims with evidence, speakers and links; getClaim follows merges", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = "claims_web_test_" + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('web-test', 'rss', 'https://example.com/feed', 1);
      insert into entities (id, type, name) values
        ('p:powell', 'person', 'Jerome Powell');
      insert into entities (id, type, name, meta) values ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana"}');
      insert into entity_profiles (entity_id, source, headline) values ('p:powell', 'wikipedia', 'Chair of the Federal Reserve');
      insert into episodes (id, source_id, kind, url, title) values (1, 'web-test', 'article', 'https://example.com/a1', 'A1');
      insert into episodes (id, source_id, kind, url, title) values (2, 'web-test', 'article', 'https://example.com/a2', 'A2');
      insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (1, 1, 0, 'x', 0, 1, '2025-01-02T10:00:00Z'), (2, 2, 0, 'y', 0, 1, '2025-01-02T11:00:00Z');
      insert into events (id, name, occurs_on, kind) values (1, 'FOMC meeting', '2026-12-17', 'scheduled');
      insert into claims (id, statement, stance, stance_entity_id, certainty, first_said_at, status) values
        (1, 'live claim', 'bullish', 'cg:solana', 'likely', '2025-01-02T10:00:00Z', 'live'),
        (2, 'merged claim', 'bullish', 'cg:solana', 'likely', '2025-01-02T10:05:00Z', 'merged'),
        (3, 'other claim', null, null, 'possible', '2025-01-01T10:00:00Z', 'live');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, retracted_at) values
        ('claim', '1', 'about', 'entity', 'cg:solana', '{}', null),
        ('claim', '1', 'about', 'entity', 'p:powell', '{}', now()),
        ('claim', '1', 'evidenced_by', 'span', '1', '{"quote":"Solana is going up","attribution":"primary","speaker_name":"Jerome Powell"}', null),
        ('entity', 'p:powell', 'voices', 'claim', '1', '{}', null),
        ('claim', '1', 'supports', 'claim', '3', '{}', null),
        ('claim', '3', 'attacks', 'claim', '1', '{}', null),
        ('claim', '2', 'supports', 'claim', '1', '{}', null),
        ('claim', '2', 'same_as', 'claim', '1', '{}', null),
        ('claim', '1', 'evidenced_by', 'span', '2', '{"quote":"Solana up, Powell says","attribution":"reported","merged_from":"2"}', null),
        ('span', '2', 're_report_of', 'span', '1', '{}', null),
        ('claim', '1', 'refers_to', 'event', '1', '{}', null);
      insert into claim_moves (claim_id, target, "window", start_price, end_price, pct_move, benchmark, benchmark_pct, data_source)
        values (1, 'coin:solana', '1h', 100, 101.2, 1.2, 'bitcoin', 0.4, 'coins'),
               (1, 'cat:solana-ecosystem', '24h', 1000, 1100, 10, 'solana', 2, 'coins');
    `);
    assert.deepEqual((await listClaims({ db, entities: ["cg:solana", "p:powell"] })).claims.map(c => c.id), ["1"]);
    await db.query(`insert into entities (id, type, name, meta) values
      ('cg:bonk', 'asset', 'Bonk', '{"symbol":"bonk","platforms":{"solana":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"}}'),
      ('cg:bitcoin', 'asset', 'Bitcoin', '{"symbol":"btc"}')`);
    const assets = await loadAssets(db);
    assert.equal(assets.find(a => a.symbol === "BTC")?.mint, null);
    assert.ok(assets.find(a => a.symbol === "BONK")?.mint);
    assert.deepEqual(recommendations(assets).map(a => a.mint), [SOL_MINT]);
    const at = Date.parse("2025-01-02T10:00:00Z");
    await db.query("insert into coingecko_cache (cache_key, payload) values ('/coins/solana/market_chart?vs_currency=usd&days=1', $1)",
      [JSON.stringify({ prices: [[at + 900000, 100.7], [at + 7200000, 999]] })]);
    const moves = await claimSeries(db, "1");
    assert.deepEqual(moves.get("coin:solana/1h")?.points, [
      { at, price: 100 }, { at: at + 900000, price: 100.7 }, { at: at + 3600000, price: 101.2 },
    ]);
    const page = await listClaims({ db, limit: 1 });
    assert.equal(page.schema_version, 2);
    assert.equal(page.claims.length, 1);
    assert.deepEqual(page.claims[0].speakers, [{ entity_id: "p:powell", name: "Jerome Powell", image: null, headline: "Chair of the Federal Reserve" }]);
    assert.equal(page.claims[0].voices, 1);
    assert.deepEqual(page.claims[0].entities, [{ id: "cg:solana", name: "Solana", type: "asset", image: null, tradable: true }]);
    assert.deepEqual(page.claims[0].stance, { value: "bullish", entity_id: "cg:solana" });
    assert.deepEqual((await listClaims({ db, q: "powell" })).claims.map((c) => c.id), ["1"], "search matches a speaker's name");
    assert.deepEqual((await listClaims({ db, source: "crypto" })).claims.map((c) => c.id), ["1"], "only claims with evidence in the group");
    assert.deepEqual((await listClaims({ db, source: "live" })).claims, []);
    assert.deepEqual((await listClaims({ db, speakers: ["p:powell"] })).claims.map((c) => c.id), ["1"], "claims a person voices");
    assert.deepEqual((await listClaims({ db, entity: "p:powell" })).claims, [], "a retracted about edge does not count");
    assert.deepEqual((await listClaims({ db, entity: "cg:solana" })).claims.map((c) => c.id), ["1"]);
    assert.deepEqual((await listVoices(["person"], db)).map((v) => [v.id, v.said, v.about]), [["p:powell", 1, 0]]);
    await db.query(`insert into memories (agent_id, scope_kind, scope_id, body, origin) values ('arguments', 'entity', 'cg:solana', 'name the chain', 'review')`);
    const graph = await memoryGraph(db, null);
    assert.deepEqual(["c:1", "c:3"].map((id) => graph.nodes.find((n) => n.id === id)!.detail), ["bullish on cg:solana · likely", "no stance · possible"]);
    assert.deepEqual(graph.nodes.map((n) => n.id).sort(), ["c:1", "c:3", "e:cg:solana", "e:p:powell", "l:1", "v:1"], "live claims, linked entities, events and lessons; no merged claim");
    assert.deepEqual(
      graph.links.map((l) => `${l.source} ${l.rel} ${l.target}`).sort(),
      ["c:1 about e:cg:solana", "c:1 refers_to v:1", "c:1 supports c:3", "c:3 attacks c:1", "e:p:powell voices c:1", "l:1 lesson e:cg:solana"],
      "retracted edges and edges from merged claims are left out",
    );
    await db.query(`update claims set first_said_at = now() - interval '3 days' where id = 1`);
    const recent = await memoryGraph(db, 14);
    assert.deepEqual(recent.nodes.map((n) => n.id).sort(), ["c:1", "e:cg:solana", "e:p:powell", "l:1", "v:1"], "claim 3 is older than the window");
    assert.deepEqual(recent.links.map((l) => `${l.source} ${l.rel} ${l.target}`).sort(), ["c:1 about e:cg:solana", "c:1 refers_to v:1", "e:p:powell voices c:1", "l:1 lesson e:cg:solana"]);
    await db.query(`update claims set first_said_at = '2025-01-02T10:00:00Z' where id = 1`);
    assert.deepEqual(await memoryGraph(db, 14), { nodes: [], links: [] }, "a lesson on an entity no recent claim names stays out");
    assert.equal(page.claims[0].evidence[0].episode.url, "https://example.com/a1");
    assert.equal(page.claims[0].evidence[0].quote, "Solana is going up");
    assert.deepEqual(page.claims[0].evidence.map((e) => [e.span_id, e.re_report_of]), [["1", null], ["2", "1"]], "a re-report points at the span it relays");
    assert.deepEqual(page.claims[0].merged_from, ["2"]);
    assert.deepEqual(page.claims[0].events, [{ id: "1", name: "FOMC meeting", occurs_on: "2026-12-17", kind: "scheduled" }]);
    assert.deepEqual(page.claims[0].supports, ["3"]);
    assert.deepEqual(page.claims[0].attacked_by, ["3"], "claim 3 attacks claim 1");
    assert.deepEqual(page.claims[0].supported_by, [], "a merged premise is not counted");
    assert.equal(page.claims[0].moves[0].pct_move, 1.2);
    assert.equal(page.claims[0].moves[0].window, "1h");
    assert.deepEqual(page.claims[0].moves.map((m) => [m.target, m.entity_id, m.benchmark]), [
      ["coin:solana", "cg:solana", "bitcoin"],
      ["cat:solana-ecosystem", null, "solana"],
    ]);
    assert.notEqual(page.next_cursor, null, "claim 3 is still to come");
    const next = await listClaims({ db, limit: 1, cursor: page.next_cursor });
    assert.deepEqual(next.claims.map((c) => c.id), ["3"]);
    assert.equal(next.claims[0].stance, null, "a claim with no stance has none");
    assert.deepEqual(next.claims[0].attacks, ["1"]);
    assert.deepEqual(next.claims[0].supported_by, ["1"], "claim 1 supports claim 3");
    assert.deepEqual(next.claims[0].attacked_by, []);
    assert.equal(next.next_cursor, null, "the merged claim is not listed");
    const merged = await getClaim("2", db);
    assert.equal(merged!.claim.id, "1");
    assert.equal(merged!.claim.merged_into, "1");
    await db.query(`update edges set retracted_at = now() where src_id = '1' and rel = 'about' and dst_id = 'cg:solana'`);
    assert.equal((await getClaim("1", db))!.claim.stance, null, "a stance whose instrument lost its about edge is not shown");
    await db.query(`update claims set status = 'retracted' where id = 3`);
    assert.equal((await getClaim("3", db))!.claim.status, "retracted", "a retracted claim is served as retracted, not live");
    await db.query(`update claims set status = 'live' where id = 3`);
    assert.equal(await getClaim("999999", db), null);
    assert.equal(await getClaim("99999999999999999999", db), null, "an id beyond bigint is not found");
    assert.deepEqual((await listClaims({ db, cursor: "1|1" })).claims.map((c) => c.id), ["1", "3"], "a malformed cursor gives the first page");
    for (const cursor of ["2025-13-45T00:00:00Z|1", "2025-02-30T00:00:00Z|1", "2025-01-01T99:99:99Z|1", "0000-01-01T00:00:00Z|1"]) {
      assert.deepEqual((await listClaims({ db, cursor })).claims.map((c) => c.id), ["1", "3"], `${cursor} gives the first page`);
    }
    assert.equal((await listClaims({ db, cursor: "2025-01-01T00:00:00Z|99999999999999999999" })).claims.length, 2);

    const speakerTitle = async () => (await getClaim("1", db))!.claim.speakers[0].headline;
    await db.query(`
      delete from entity_profiles where entity_id = 'p:powell';
      update edges set meta = meta || '{"speaker_id":"p:other","speaker_role":"Unrelated title"}'
        where rel = 'evidenced_by' and src_id = '1' and dst_id = '2';
    `);
    assert.equal(await speakerTitle(), null, "a different speaker's role is never borrowed");
    await db.query(`update edges set meta = meta || '{"speaker_id":"p:powell","speaker_role":"Chair, Federal Reserve"}'
      where rel = 'evidenced_by' and src_id = '1' and dst_id = '1'`);
    assert.equal(await speakerTitle(), "Chair, Federal Reserve");
    assert.equal((await listVoices(["person"], db))[0].headline, "Chair, Federal Reserve");
    await db.query(`update edges set retracted_at = now() where rel = 'evidenced_by' and src_id = '1' and dst_id = '1'`);
    assert.equal(await speakerTitle(), null, "retracted evidence cannot supply a role");
    await db.query(`update entities set meta = '{"role":"Economist"}' where id = 'p:powell'`);
    assert.equal(await speakerTitle(), "Economist");
    await db.query(`insert into entity_profiles (entity_id, source, headline, roles)
      values ('p:powell', 'wikipedia', 'Biography', '[{"title":"Chair","org":"Federal Reserve"}]')`);
    assert.equal(await speakerTitle(), "Chair, Federal Reserve");
    await db.query(`update entity_profiles set source = 'manual', headline = 'Edited title' where entity_id = 'p:powell'`);
    assert.equal(await speakerTitle(), "Edited title");
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
