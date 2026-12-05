import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { runAgent, type Agent } from '../src/agent.ts';
import type { ClaudeMeta } from '../src/llm.ts';

const meta = (error: string | null = null): ClaudeMeta => ({ model: 'test', duration_ms: 1, usage: null, cost_usd: 0, error }) as ClaudeMeta;

const agent: Agent<string, string[], number> = {
  id: 'test-agent',
  prompt: { version: 'v1', body: 'p' },
  schema: () => ({}),
  message: (input) => input,
  parse: (output) => {
    const rows = (output as { rows?: unknown }).rows;
    if (!Array.isArray(rows)) throw new Error('no rows');
    return rows as string[];
  },
  store: async (tx, _callId, _input, rows) => {
    for (const v of rows) {
      if (v === 'BREAK') throw new Error('boom');
      await tx.query('insert into agent_rows (v) values ($1)', [v]);
    }
    return rows.length;
  },
};

test('runAgent records the subject, stores answer and call atomically, and logs failures once', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'agent_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query('create table agent_rows (v text)');
    const ok = await runAgent(db, agent, { kind: 'episode', id: '7' }, 'in', async () => ({ output: { rows: ['a', 'b'] }, meta: meta() }));
    assert.equal(ok.result, 2);
    assert.deepEqual((await db.query(`select step, subject_kind, subject_id, item_id, error from llm_calls where id = $1`, [ok.callId])).rows,
      [{ step: 'test-agent', subject_kind: 'episode', subject_id: '7', item_id: null, error: null }]);
    const failed = await runAgent(db, agent, { kind: 'episode', id: '8' }, 'in', async () => ({ output: null, meta: meta('rate limited') }));
    assert.equal(failed.error, 'rate limited');
    const bad = await runAgent(db, agent, { kind: 'episode', id: '9' }, 'in', async () => ({ output: { nope: 1 }, meta: meta() }));
    assert.match(bad.error!, /^bad answer: /);
    const rolled = await runAgent(db, agent, { kind: 'episode', id: '10' }, 'in', async () => ({ output: { rows: ['ok', 'BREAK'] }, meta: meta() }));
    assert.match(rolled.error!, /^store failed: /);
    assert.equal((await db.query(`select count(*)::int n from agent_rows where v = 'ok'`)).rows[0].n, 0, 'the rolled-back store left no rows');
    assert.equal((await db.query(`select count(*)::int n from agent_rows`)).rows[0].n, 2);
    assert.equal((await db.query(`select count(*)::int n from llm_calls where subject_id = '10'`)).rows[0].n, 1);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
