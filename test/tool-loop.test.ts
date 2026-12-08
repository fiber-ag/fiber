import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTurn, renderTranscript, runToolLoop, spend, toolCatalogText, turnSchema, type LoopSpec } from '../src/tool-loop.ts';
import { withSchema, meta } from './schema.ts';
import type { RunClaude } from '../src/llm.ts';

test('tool schema and catalog derive names and argument fields', () => {
  const tools = [{ name: 'fetch', description: 'Read URL', args: ['url'] }];
  const finals = [{ name: 'choose', description: 'Choose ref', args: ['ref', 'reason'] }];
  const schema = JSON.parse(JSON.stringify(turnSchema(tools, finals)));
  assert.deepEqual(schema.properties.tool.enum, ['fetch', 'choose']);
  assert.deepEqual(schema.properties.args.required, ['url', 'ref', 'reason']);
  assert.deepEqual(JSON.parse(JSON.stringify(turnSchema(tools, finals, true))).properties.tool.enum, ['choose']);
  assert.match(toolCatalogText(tools, finals), /choose\(ref, reason\)/);
  assert.throws(() => parseTurn({ tool: 'other', note: '', args: {} }, ['choose']));
  assert.throws(() => parseTurn({ tool: 'choose', note: '', args: { ref: '' } }, ['choose']));
  assert.deepEqual(spend({ turns: 2, fetches: 1, costUsd: 1 }, { turns: 0, fetches: 0, costUsd: 0 }, { turns: 1 }).remaining, { turns: 1, fetches: 1, costUsd: 1 });
  assert.equal(renderTranscript('', [{ action: { note: '', tool: 'a', args: {} }, observation: 'x'.repeat(2000) }], { turns: 1, fetches: 1, costUsd: 1 }).includes('x'.repeat(1501)), false);
});

test('tools run outside transaction, finals reject and commit atomically with calls', () => withSchema('tool_loop', async (db) => {
  await db.query(`create table chosen (call_id bigint references llm_calls, value text)`);
  let fetched = false;
  const spec: LoopSpec<null, string> = {
    id: 'test-loop', prompt: { version: 'v1', body: 'Choose' }, subject: { kind: 'entity', id: 'p:test' }, dossier: 'dossier', attempt: 'a1',
    budget: { turns: 5, fetches: 1, costUsd: 1 },
    tools: [{ name: 'fetch', description: 'fetch', args: ['url'], execute: async () => { fetched = true; return 'ref img1'; } }],
    finals: [{ name: 'choose', description: 'choose', args: ['ref'], commit: async (tx, callId, _s, args) => {
      if (args.ref !== 'img1') return { rejected: 'unknown ref' };
      await tx.query('insert into chosen values ($1, $2)', [callId, args.ref]);
      return { done: args.ref };
    } }],
  };
  const actions = [{ tool: 'fetch', args: { url: 'https://example.com' } }, { tool: 'choose', args: { ref: 'unknown' } }, { tool: 'choose', args: { ref: 'img1' } }];
  let turn = 0;
  const run: RunClaude = async (req) => {
    if (turn) {
      assert.equal(fetched, true);
      assert.deepEqual(JSON.parse(JSON.stringify(req.schema)).properties.tool.enum, ['choose']);
    }
    if (turn === 2) assert.match(req.user, /rejected: unknown ref/);
    return { output: { note: '', ...actions[turn++] }, meta: meta(0.001) };
  };
  const r = await runToolLoop(db, spec, null, run);
  assert.equal(r.kind, 'done'); assert.equal(r.spent.turns, 3); assert.equal(r.spent.fetches, 1);
  assert.equal((await db.query('select * from chosen join llm_calls on chosen.call_id = llm_calls.id')).rowCount, 1);
  assert.deepEqual((await db.query('select distinct subject_kind, context->>\'attempt\' as attempt from llm_calls')).rows, [{ subject_kind: 'entity', attempt: 'a1' }]);
  for (const budget of [{ turns: 1, fetches: 1, costUsd: 1 }, { turns: 5, fetches: 1, costUsd: 0.0001 }]) {
    const exhausted = await runToolLoop(db, { ...spec, budget }, null, async () => ({ output: { note: '', tool: 'fetch', args: { url: 'https://example.com' } }, meta: meta(0.001) }));
    assert.equal(exhausted.kind, 'exhausted'); assert.equal(exhausted.spent.turns, 1);
  }
  const failed = await runToolLoop(db, { ...spec, finals: [{ ...spec.finals[0], commit: async (tx, callId) => { await tx.query('insert into chosen values ($1, $2)', [callId, 'rollback']); throw new Error('failed commit'); } }] }, null, async () => ({ output: { note: '', tool: 'choose', args: { ref: 'img1' } }, meta: meta(0.001) }));
  assert.equal(failed.kind, 'error');
  assert.equal((await db.query(`select * from chosen where value = 'rollback'`)).rowCount, 0);
  assert.equal((await db.query(`select * from llm_calls where error like '%failed commit%'`)).rowCount, 1);
}));
