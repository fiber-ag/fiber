import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import type { RunClaude } from '../src/llm.ts';
import { checkDebate, debatesOnce, type DebateBody, type DebateClaim } from '../src/pipeline/debate.ts';
import { meta, withSchema } from './schema.ts';

const dc = (id: string, stance: 'bullish' | 'bearish', statement: string): DebateClaim => ({ id, stance, speaker: null, statement, quote: '' });
const claims = [dc('1', 'bullish', 'Quantum fear is overblown'), dc('2', 'bearish', 'Quantum can break keys'), dc('3', 'bearish', 'Bitcoin falls to $35,000')];
const body = (over: Partial<DebateBody['arguments'][number]> = {}): DebateBody => ({
  arguments: [
    { title: 'Quantum and security', bullish: 'Fear is overblown', bearish: 'Keys can be broken', claims: ['1', '2'], ...over },
    { title: 'Price levels', bullish: '', bearish: 'Falls to $35,000', claims: ['3'] },
  ],
});

test('checkDebate accepts a grouping that cites each claim once', () => {
  assert.deepEqual(checkDebate(body(), claims), []);
});

test('checkDebate rejects unknown ids, reuse, a missing position and a foreign number', () => {
  assert.deepEqual(checkDebate(body({ claims: ['1', '2', '9'] }), claims), ['argument 0 cites 9, not in the debate']);
  assert.deepEqual(checkDebate(body({ claims: ['1', '2', '3'] }), claims), ['argument 1 cites 3, already in another argument', 'argument 1 bearish states 35000, not in its opinions']);
  assert.deepEqual(checkDebate(body({ bearish: '' }), claims), ['argument 0 has bearish opinions but no bearish position']);
  assert.deepEqual(checkDebate(body({ bullish: 'Safe until 2040' }), claims), ['argument 0 bullish states 2040, not in its opinions']);
});

const SEED = `
  insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin');
  insert into entities (id, type, name) select 'p:' || n, 'person', 'Person ' || n from generate_series(1, 8) n;
  insert into claims (id, statement, certainty, kind, stance, stance_entity_id, status, first_said_at)
    select n, 'Opinion ' || n, 'likely', 'opinion', case when n % 2 = 0 then 'bullish' else 'bearish' end, 'cg:bitcoin', 'live', '2026-12-01T10:00:00Z' from generate_series(1, 8) n;
  insert into edges (src_kind, src_id, rel, dst_kind, dst_id) select 'entity', 'p:' || n, 'voices', 'claim', n::text from generate_series(1, 8) n;
`;

test('debatesOnce stores one grouping per two-sided topic and waits for new voices before regrouping', async () => {
  await withSchema('debate_test', async (db: Db) => {
    await db.query(SEED);
    const answer: DebateBody = { arguments: [
      { title: 'Even claims', bullish: 'They go up', bearish: '', claims: ['2', '4', '6', '8'] },
      { title: 'Odd claims', bullish: '', bearish: 'They go down', claims: ['1', '3', '5', '7'] },
    ] };
    const run: RunClaude = async () => ({ output: answer, meta: meta() });
    assert.deepEqual(await debatesOnce(db, { run }), { calls: 1, written: 1, rejected: 0, cost_usd: 0.01 });
    assert.deepEqual((await db.query(`select topic, version, body from topic_debates`)).rows, [{ topic: 'cg:bitcoin', version: 1, body: answer }]);
    assert.equal((await debatesOnce(db, { run })).calls, 0);
  });
});
