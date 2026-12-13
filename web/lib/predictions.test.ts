import assert from "node:assert/strict";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";
import { predictionPage, hitRateLine, hitRates, listPredictions, listSpeakerPredictions, toHitRate, videoLink } from "./predictions.ts";

test("a rate shows only from five settled predictions", () => {
  assert.equal(toHitRate({ settled: 4, hits: 4, unresolved: 0, open: 1 }).rate, null);
  assert.equal(toHitRate({ settled: 10, hits: 7, unresolved: 2, open: 4 }).rate, 0.7);
  assert.deepEqual(toHitRate(undefined), { settled: 0, hits: 0, unresolved: 0, open: 0, rate: null });
});

test("video link carries the quote's second", () => {
  assert.equal(videoLink("abc", 125), "https://www.youtube.com/watch?v=abc&t=125");
  assert.equal(videoLink("abc", null), "https://www.youtube.com/watch?v=abc");
});

test("hit rate line", () => {
  assert.equal(hitRateLine(toHitRate({ settled: 10, hits: 7, unresolved: 2, open: 4 })), "70% · 7 of 10 came true · 2 unresolved · 4 open");
  assert.equal(hitRateLine(toHitRate({ settled: 3, hits: 2, unresolved: 1, open: 4 })), "3 settled · 1 unresolved · 4 open");
  assert.equal(hitRateLine(toHitRate({ settled: 3, hits: 2, unresolved: 0, open: 4 })), "3 settled · 4 open");
});

test("open and resolved predictions leave out unchecked past-due rows, name a speaker only when the row counts, and rates come in one batch", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = "predictions_web_test_" + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    const day = async (offset: number) =>
      (await db.query(`select to_char((now() at time zone 'utc')::date + $1::int, 'YYYY-MM-DD') d`, [offset])).rows[0].d as string;
    const [yesterday, today, later] = [await day(-1), await day(0), await day(30)];
    await db.query(`
      insert into sources (id, kind, url, tier) values ('yt', 'rss', 'https://example.com/yt', 1);
      insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee');
      insert into stream_sessions (id, source_id, video_id, status) values ('00000000-0000-0000-0000-0000000000a1', 'yt', 'v1', 'stopped');
      insert into videos (video_id, source_id, title, status, session_id) values ('v1', 'yt', 'Talk', 'fetched', '00000000-0000-0000-0000-0000000000a1');
      insert into episodes (id, source_id, kind, url, title, stream_session_id) values (1, 'yt', 'stream', 'u', 't', '00000000-0000-0000-0000-0000000000a1');
      insert into spans (id, episode_id, ord, text, char_start, char_end, said_at, t0) values (1, 1, 0, 'x', 0, 1, now(), 5);
      insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (7, 'arguments', 'video-v1', 'm', '', 'window', '1:0');`);
    const claims: [number, string | null, boolean][] = [
      [1, yesterday, true], // past target, never checked: not open
      [2, today, true],
      [3, later, true],
      [4, later, false], // review failed on speaker
      [5, null, true],
    ];
    for (const [id, target] of claims) {
      await db.query(
        `insert into claims (id, statement, certainty, prediction, target_time, first_said_at, call_id, kind, draft_key)
         values ($1, $2, 'likely', $3, $4, now(), 7, 'prediction', $2)`,
        [id, `c${id}`, JSON.stringify({ type: "event", resolves_if: "x", threshold: null, target_time: target }), target],
      );
      await db.query(
        `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values ('claim', $1, 'evidenced_by', 'span', '1', $2), ('entity', 'p:ann', 'voices', 'claim', $1, '{}')`,
        [String(id), JSON.stringify({ quote: "q", attribution: "primary", speaker_id: "p:ann", speaker_source: "title" })],
      );
    }
    const pass = { grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true, speaker: true, kind: true, note: "" };
    await db.query(`insert into llm_calls (step, prompt_version, model, input, output, subject_kind, subject_id) values ('review', 'v3', 'm', '', $1, 'call', '7')`, [
      JSON.stringify({ reviews: claims.map(([id, , ok]) => ({ key: `c${id}`, ...pass, speaker: ok })) }),
    ]);
    const filters = { speaker: "ann", topic: "", deadline: "any" } as const;
    const page = await predictionPage("open", filters, 0, db);
    assert.equal(page.current, 1);
    assert.deepEqual(page.counts, { open: 3, resolved: 0, inconclusive: 0 });
    assert.deepEqual(page.rows.map(p => p.statement), ["c2", "c3", "c5"]);
    assert.equal(page.rows[0].source_kind, "video");
    assert.deepEqual((await predictionPage("open", { ...filters, deadline: "undated" }, 7, db)).rows.map(p => p.statement), ["c5"]);
    assert.equal((await predictionPage("open", { ...filters, topic: "C2" }, 1, db)).counts.open, 1);
    const rows = await listPredictions("open", db);
    assert.deepEqual(
      rows.map((r) => [r.statement, r.speaker_id, r.speaker_name, r.counts]),
      [
        ["c2", "p:ann", "Ann Lee", true],
        ["c3", "p:ann", "Ann Lee", true],
        ["c4", null, null, false],
        ["c5", "p:ann", "Ann Lee", true],
      ],
    );
    assert.deepEqual([rows[0].video_title, rows[0].t0, rows[0].said_on], ["Talk", 5, today], "the talk, the second and the day it was said");
    assert.deepEqual((await listSpeakerPredictions("p:ann", db)).map((r) => r.statement), ["c1", "c2", "c3", "c5"]);
    assert.deepEqual(await listPredictions("resolved", db), [], "nothing checked yet: an honest empty list");

    await db.query(`insert into claim_verdicts (claim_id, verdict, method, reason) values (1, 'true', 'price', 'SOL closed above'), (4, 'false', 'human', 'did not ship')`);
    const resolved = await listPredictions("resolved", db);
    assert.deepEqual(
      resolved.map((r) => [r.statement, r.speaker_name, r.verdict, r.verdict_reason]),
      [
        ["c4", null, "false", "did not ship"],
        ["c1", "Ann Lee", "true", "SOL closed above"],
      ],
      "latest target first; a row that does not count stays unnamed",
    );
    assert.deepEqual((await listPredictions("open", db)).map((r) => r.statement), ["c2", "c3", "c5"], "a verdict moves a row out of open");
    const rates = await hitRates(["p:ann", "p:nobody", "p:ann"], db);
    assert.deepEqual([...rates.keys()], ["p:ann", "p:nobody"]);
    assert.deepEqual(rates.get("p:ann"), { settled: 1, hits: 1, unresolved: 0, open: 3, rate: null }, "below five settled there is no percentage");
    assert.deepEqual(rates.get("p:nobody"), toHitRate(undefined));
    await db.query(`insert into claim_verdicts (claim_id, verdict, method, reason) values (2, 'unresolved', 'human', 'Insufficient evidence')`);
    assert.deepEqual((await listPredictions("inconclusive", db)).map((r) => r.statement), ["c2"]);
    assert.deepEqual((await listPredictions("resolved", db)).map((r) => r.statement), ["c4", "c1"]);
    assert.equal((await hitRates(["p:ann"], db)).get("p:ann")?.settled, 1);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
