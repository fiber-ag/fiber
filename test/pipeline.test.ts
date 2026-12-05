import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import type { RunClaude } from '../src/llm.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';

const speaker = (entity_id: string | null) => ({ entity_id, name: null, role: null });
const claim = (key: string, about: string, span: number, quote: string, who: string | null) => ({
  key, statement: key, stance: 'neutral', certainty: 'likely', condition: null, target: null, prediction: null, about: [about],
  evidence: [{ span, quote, attribution: 'reported', speaker: speaker(who) }],
});
const run: RunClaude = async () => ({
  output: {
    claims: [claim('c1', 't:rates', 1, 'Powell said rate cut ahead', 'p:powell'), claim('c2', 'cg:solana', 2, 'SOL rallied', null), claim('c3', 'cg:solana', 2, 'SOL crashed', null)],
    links: [{ from: 'c2', rel: 'supports', to: 'c1' }],
  },
  meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0.01, error: null },
});

test('pipelineOnce builds episodes, files claims with edges, and is idempotent', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'pipeline_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  const log = console.log;
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
      insert into items (id, source_id, url, title, body, published_at, triage) values
        ('a1', 's-rss', 'https://example.com/a1', 'Markets update', E'Powell said rate cut ahead.\\n\\nSOL rallied.', '2026-12-01T10:00:00Z', 'in');
      insert into entities (id, type, name) values
        ('p:powell', 'person', 'Powell'), ('t:rates', 'topic', 'Rates'), ('cg:solana', 'asset', 'Solana');
      insert into entity_aliases (entity_id, alias, mode) values
        ('p:powell', 'Powell', 'word_ci'), ('t:rates', 'rate cut', 'word_ci'), ('cg:solana', 'SOL', 'word_ci');
    `);
    console.log = () => {};
    assert.equal((await pipelineOnce(db, { run, limit: 0 })).calls, 0, 'limit 0 makes no model call');
    assert.deepEqual(await pipelineOnce(db, { run }), { episodes: 1, calls: 1, errors: 0, filed: 2, dropped: 2, cost_usd: 0.01 });
    assert.deepEqual(await pipelineOnce(db, { run }), { episodes: 0, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 });
    console.log = log;
    const edges = (await db.query(`select rel, src_kind, dst_kind, meta->>'quote' as quote from edges order by rel, dst_id`)).rows;
    assert.deepEqual(edges.map((e) => e.rel), ['about', 'about', 'evidenced_by', 'evidenced_by', 'supports', 'voices']);
    assert.equal(edges.find((e) => e.rel === 'voices').src_kind, 'entity');
    assert.deepEqual((await db.query(`select step, subject_kind, prompt_version, dropped from llm_calls`)).rows,
      [{ step: 'arguments', subject_kind: 'episode', prompt_version: 'v1', dropped: ['quote not in span 2', 'claim c3: no evidence'] }], 'drop reasons are stored on the call');

    console.log = () => {};
    assert.equal((await pipelineOnce(db, { run, version: 'v2', prompt: { version: 'v2', body: 'test' } })).filed, 2);
    console.log = log;
    const byVersion = (await db.query(
      `select l.prompt_version, c.status, count(*)::int as n from claims c join llm_calls l on l.id = c.call_id group by 1, 2 order by 1, 2`)).rows;
    assert.deepEqual(byVersion, [
      { prompt_version: 'v1', status: 'retracted', n: 2 },
      { prompt_version: 'v2', status: 'live', n: 2 },
    ], 'a new prompt version retracts the earlier version\'s claims');
    assert.equal((await db.query(`select 1 from edges where rel = 'supports'`)).rowCount, 2, 'edges are kept');
  } finally {
    console.log = log;
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
