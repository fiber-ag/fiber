import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costReport } from '../src/cost-report.ts';
import { withSchema } from './schema.ts';

const from = new Date('2026-12-01T00:00:00Z');
const to = new Date('2026-12-02T00:00:00Z');
const usage = (cost: number) => JSON.stringify({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4, cost_usd: cost });

test('cost report splits shadow calls out and normalizes by items and claims', () => withSchema('cost_report', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1)`);
  await db.query(
    `insert into items (id, source_id, url, title, body, ingested_at, triage)
     select 'i' || n, 's-rss', 'https://example.com/' || n, 't', 'b', '2026-12-01T06:00:00Z', 'in' from generate_series(1, 4) n`);
  await db.query(
    `insert into llm_calls (id, step, prompt_version, model, input, usage, context, created_at) values
       (1, 'resolve', 'v1', 'claude-sonnet-5-5', '', $1, null, '2026-12-01T07:00:00Z'),
       (2, 'resolve', 'v1', 'claude-sonnet-5-5', '', $1, null, '2026-12-01T08:00:00Z'),
       (3, 'resolve', 'v1', 'claude-haiku-5-5', '', $2, '{"shadow_of":"1"}', '2026-12-01T07:00:00Z'),
       (4, 'resolve', 'v1', 'claude-sonnet-5-5', '', $3, null, '2026-11-30T07:00:00Z')`,
    [usage(0.01), usage(0.001), usage(5)]);
  await db.query(
    `insert into claims (statement, stance, certainty, first_said_at, call_id, created_at) values
       ('a', null, 'likely', '2026-12-01T07:00:00Z', 1, '2026-12-01T07:00:00Z'),
       ('b', null, 'likely', '2026-12-01T08:00:00Z', 2, '2026-12-01T08:00:00Z')`);
  const r = await costReport(db, { from, to });
  assert.deepEqual(r.rows.map((x) => [x.step, x.model, x.calls]), [['resolve', 'claude-sonnet-5-5', 2]]);
  assert.deepEqual(r.shadow.map((x) => [x.step, x.model, x.calls]), [['resolve', 'claude-haiku-5-5', 1]]);
  assert.deepEqual([r.items, r.claims], [4, 2]);
  assert.equal(r.total, 0.02);
  assert.equal(r.per_item, 0.005);
  assert.equal(r.per_claim, 0.01);
  assert.equal(r.calls_per_claim, 1);
}));

test('an empty window reports null ratios, not Infinity', () => withSchema('cost_empty', async (db) => {
  const r = await costReport(db, { from, to });
  assert.deepEqual([r.total, r.per_item, r.per_claim, r.calls_per_claim], [0, null, null, null]);
}));
