import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { makePool } from "../../src/db/pool.ts";
import { migrate } from "../../src/db/migrate.ts";
import { FIRST_BRIEF_CLAIMS, REWRITE_CLAIMS, V, queuesSql } from "./queues.ts";

test("queue constants stay in sync with src/pipeline", () => {
  const briefSrc = readFileSync(new URL("../../src/pipeline/brief.ts", import.meta.url), "utf8");
  const storiesSrc = readFileSync(new URL("../../src/pipeline/stories.ts", import.meta.url), "utf8");
  assert.equal(FIRST_BRIEF_CLAIMS, Number(/FIRST_BRIEF_CLAIMS\s*=\s*(\d+)/.exec(briefSrc)?.[1]));
  assert.equal(REWRITE_CLAIMS, Number(/REWRITE_CLAIMS\s*=\s*(\d+)/.exec(briefSrc)?.[1]));
  assert.equal(V.brief, /BRIEF_PROMPT\s*=\s*'([^']+)'/.exec(briefSrc)?.[1]);
  assert.equal(V.story, /STORY_PROMPT\s*=\s*'([^']+)'/.exec(storiesSrc)?.[1]);
});

test("verdict queue counts due article claims, not only video claims", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/fiber_test");
  const admin = makePool(url.href);
  const schema = "queues_web_test_" + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    // Article claims as src/verdicts/run.ts dueClaims sees them: reported attribution, no speaker_source.
    // 11 (fact) and 12 (past-due prediction) are due; 13 has no known speaker.
    const ev = (speaker: string | null) => JSON.stringify({ quote: "q", attribution: "reported", speaker_id: speaker, speaker_source: null });
    const pass = { grounded: true, faithful: true, entities: true, target: true, no_outlet: true, prediction: true, speaker: true, kind: true, note: "" };
    await db.query(`
      insert into sources (id, kind, url, tier) values ('rss', 'rss', 'https://example.com/feed', 1);
      insert into entities (id, type, name) values ('p:greg', 'person', 'Greg');
      insert into episodes (id, source_id, kind, url, title, published_at) values (2, 'rss', 'article', 'https://example.com/a', 'News', '2024-09-01T10:00:00Z');
      insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (3, 2, 0, 'q', 0, 1, '2024-09-01T10:00:00Z');
      insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (9, 'arguments', 'v6', 't', '', 'episode', '2');
      insert into claims (id, statement, certainty, prediction, target_time, first_said_at, call_id, kind, draft_key) values
        (11, 'fact', 'likely', null, null, '2024-09-01T10:00:00Z', 9, 'fact', 'c11'),
        (12, 'pred', 'likely', '{"type":"event","resolves_if":"x","threshold":null,"target_time":"2025-01-31"}', '2025-01-31', '2024-09-01T10:00:00Z', 9, 'prediction', 'c12'),
        (13, 'nobody', 'likely', null, null, '2024-09-01T10:00:00Z', 9, 'fact', 'c13');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, call_id) values
        ('claim', '11', 'evidenced_by', 'span', '3', '${ev("p:greg")}', 9), ('claim', '12', 'evidenced_by', 'span', '3', '${ev("p:greg")}', 9),
        ('claim', '13', 'evidenced_by', 'span', '3', '${ev(null)}', 9),
        ('entity', 'p:greg', 'voices', 'claim', '11', '{}', 9), ('entity', 'p:greg', 'voices', 'claim', '12', '{}', 9);`);
    await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id, output) values (10, 'review', 'v3', 't', '', 'call', '9', $1)`,
      [JSON.stringify({ reviews: [11, 12, 13].map((id) => ({ key: `c${id}`, ...pass })) })]);
    assert.equal((await db.query(queuesSql(7))).rows[0].verdicts, 1);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
