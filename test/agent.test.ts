import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { loadPrompt, runAgent, shadowModel, shadowsSettled, stepModel, type Agent } from '../src/agent.ts';
import { withSchema } from './schema.ts';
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

test('FIBER_MODEL_<STEP> overrides the agent model; hyphens become underscores', () => {
  assert.equal(stepModel('story-brief', 'sonnet', { FIBER_MODEL_STORY_BRIEF: 'haiku' }), 'haiku');
  assert.equal(stepModel('resolve', 'sonnet', {}), 'sonnet');
  assert.equal(stepModel('resolve', undefined, {}), undefined);
  assert.throws(() => stepModel('resolve', 'sonnet', { FIBER_MODEL_RESOLVE: 'opus' }), /unknown model opus in FIBER_MODEL_RESOLVE/);
  assert.equal(shadowModel('resolve', { FIBER_SHADOW_RESOLVE: 'haiku' }), 'haiku');
  assert.equal(shadowModel('resolve', {}), null);
  assert.throws(() => shadowModel('story-brief', { FIBER_SHADOW_STORY_BRIEF: 'gpt' }), /unknown model gpt in FIBER_SHADOW_STORY_BRIEF/);
});

const verdictAgent = (stored: string[]): Agent<string, string, string> => ({
  id: 'resolve',
  model: 'sonnet',
  prompt: { version: 'v1', body: 'p' },
  schema: () => ({}),
  message: (input) => input,
  parse: (output) => String((output as { verdict: string }).verdict),
  store: async (_tx, _callId, _input, v) => (stored.push(v), v),
});

async function withShadow(fn: () => Promise<void>) {
  process.env.FIBER_SHADOW_RESOLVE = 'haiku';
  try { await fn(); } finally { delete process.env.FIBER_SHADOW_RESOLVE; }
}

test('a shadow call runs beside the main call under its own step, is logged with shadow_of, and never stores', () => withShadow(() => withSchema('agent_shadow', async (db) => {
  const stored: string[] = [];
  const models: (string | undefined)[] = [];
  const r = await runAgent(db, verdictAgent(stored), { kind: 'pair', id: '1:2' }, 'A vs B', async (req) => {
    models.push(req.model);
    return { output: { verdict: req.model === 'haiku' ? 'different' : 'same' }, meta: { ...meta(), model: `m-${req.model}` } };
  });
  assert.equal(r.result, 'same');
  assert.deepEqual(stored, ['same']);
  assert.deepEqual(models.sort(), ['haiku', 'sonnet']);
  await shadowsSettled();
  const { rows } = await db.query(`select id::text, step, subject_id, model, output, context, error from llm_calls order by id`);
  assert.deepEqual(rows.map((x) => [x.step, x.subject_id, x.model, x.output.verdict]),
    [['resolve', '1:2', 'm-sonnet', 'same'], ['resolve:shadow', '1:2', 'm-haiku', 'different']]);
  assert.deepEqual(rows[1].context, { shadow_of: r.callId });
})));

test('a failing shadow call leaves the main call stored and logs the shadow error', () => withShadow(() => withSchema('agent_shadow_err', async (db) => {
  const stored: string[] = [];
  const r = await runAgent(db, verdictAgent(stored), { kind: 'pair', id: '1:2' }, 'A vs B', async (req) => {
    if (req.model === 'haiku') throw new Error('claude killed by SIGKILL');
    return { output: { verdict: 'same' }, meta: meta() };
  });
  assert.equal(r.result, 'same');
  await shadowsSettled();
  const { rows } = await db.query(`select step, output, error from llm_calls where step = 'resolve:shadow'`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].output, null);
  assert.match(rows[0].error, /SIGKILL/);
})));

test('runAgent returns without waiting for a slow shadow; the shadow row lands once it settles', () => withShadow(() => withSchema('agent_shadow_slow', async (db) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const r = await runAgent(db, verdictAgent([]), { kind: 'pair', id: '1:2' }, 'A vs B', async (req) => {
    if (req.model === 'haiku') await gate;
    return { output: { verdict: 'same' }, meta: meta() };
  });
  assert.equal(r.result, 'same');
  assert.equal((await db.query(`select 1 from llm_calls where step = 'resolve:shadow'`)).rowCount, 0);
  release();
  await shadowsSettled();
  assert.equal((await db.query(`select 1 from llm_calls where step = 'resolve:shadow'`)).rowCount, 1);
})));

test('a mistyped FIBER_SHADOW_<STEP> skips the shadow and leaves the step running', () => withSchema('agent_shadow_typo', async (db) => {
  process.env.FIBER_SHADOW_RESOLVE = 'haiuk';
  const error = console.error;
  console.error = () => {};
  try {
    const r = await runAgent(db, verdictAgent([]), { kind: 'pair', id: '1:2' }, 'A vs B', async () => ({ output: { verdict: 'same' }, meta: meta() }));
    assert.equal(r.result, 'same');
    await shadowsSettled();
    assert.deepEqual((await db.query(`select step from llm_calls`)).rows.map((x) => x.step), ['resolve']);
  } finally {
    delete process.env.FIBER_SHADOW_RESOLVE;
    console.error = error;
  }
}));

test('loadPrompt expands shared partials across active arguments and review prompts', async () => {
  for (const [dir, version] of [
    ['arguments', 'v6'], ['arguments', 'stream-v4'], ['arguments', 'video-v3'], ['arguments', 'x-v1'],
    ['review', 'v4'], ['review', 'v5'],
  ] as const) {
    const p = await loadPrompt(dir, version);
    assert.ok(!p.body.includes('{{'), `${dir}/${version} has unexpanded template syntax`);
    assert.ok(p.body.includes('price, market-cap, volume, tvl, valuation'), `${dir}/${version} missing shared targets`);
    assert.ok(p.body.includes('certain') && p.body.includes('NEVER certain') || p.body.includes('never certain'), `${dir}/${version} missing aligned certainty rule`);
  }
});
