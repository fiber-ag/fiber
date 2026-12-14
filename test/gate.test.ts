import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WIDE_GATE_VERSION, gateUntriaged } from '../src/gate.ts';
import type { ClaudeRequest, RunClaude } from '../src/llm.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { meta, withSchema } from './schema.ts';

test('gateUntriaged admits a market-relevant unmatched item', () => withSchema('gate_admit', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 's-rss', 'https://example.com/i1', 'Jensen Huang testifies before Senate on AI chip exports',
       'Nvidia CEO Jensen Huang told senators export curbs hurt US leadership in AI chips.', now() - interval '1 hour', 'out');
  `);
  const calls: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    calls.push(req);
    return { output: { extract: true, reason: 'policy on chips' }, meta: meta(0.002) };
  };

  const res = await gateUntriaged(db, { run });
  assert.deepEqual(res, { checked: 1, admitted: 1, cost_usd: 0.002 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'haiku');
  assert.equal(calls[0].thinking, false);
  assert.match(calls[0].system, /listed company/);
  assert.match(calls[0].user, /Jensen Huang testifies before Senate on AI chip exports/);

  assert.equal((await db.query(`select triage from items where id = 'i1'`)).rows[0].triage, 'in');
  assert.deepEqual(
    (await db.query(`select item_id, step, prompt_version, subject_kind, subject_id, output->>'extract' as extract from llm_calls`)).rows,
    [{ item_id: 'i1', step: 'gate', prompt_version: WIDE_GATE_VERSION, subject_kind: 'item', subject_id: 'i1', extract: 'true' }],
  );
}));

test('gateUntriaged is idempotent', () => withSchema('gate_idempotent', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('yes-item', 's-rss', 'https://example.com/1', 'Fed signals pause', 'Officials signaled rates stay on hold.', now() - interval '1 hour', 'out'),
      ('no-item', 's-rss', 'https://example.com/2', 'Best summer salads', 'Tomatoes and basil are in season.', now() - interval '1 hour', 'out');
  `);
  let calls = 0;
  const run: RunClaude = async (req) => {
    calls++;
    const yes = /Fed signals pause/.test(req.user);
    return { output: { extract: yes, reason: yes ? 'rate policy' : 'lifestyle' }, meta: meta(0.001) };
  };

  const first = await gateUntriaged(db, { run });
  assert.deepEqual(first, { checked: 2, admitted: 1, cost_usd: 0.002 });
  assert.equal(calls, 2);

  const second = await gateUntriaged(db, { run });
  assert.deepEqual(second, { checked: 0, admitted: 0, cost_usd: 0 });
  assert.equal(calls, 2);
}));

test('gateUntriaged ignores telegram and items older than maxAgeDays', () => withSchema('gate_filters', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('s-rss', 'rss', 'https://example.com/feed', 1),
      ('s-cg', 'coingecko', 'https://example.com/cg', 1),
      ('s-tg', 'telegram', 'https://t.me/example', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('fresh-cg', 's-cg', 'https://example.com/cg1', 'Chipmaker beats earnings', 'Revenue rose 40%.', now() - interval '2 days', 'out'),
      ('tg', 's-tg', 'https://t.me/example/1', 'Telegram alert', 'Big macro move.', now() - interval '1 hour', 'out'),
      ('stale', 's-rss', 'https://example.com/old', 'Old news', 'Happened two weeks ago.', now() - interval '10 days', 'out'),
      ('null-date', 's-rss', 'https://example.com/null', 'Undated news', 'No timestamp.', null, 'out'),
      ('already-in', 's-rss', 'https://example.com/in', 'Already matched', 'Bitcoin rose.', now() - interval '1 hour', 'in');
  `);
  const seen: string[] = [];
  const run: RunClaude = async (req) => {
    seen.push(/Title: (.*)/.exec(req.user)![1]);
    return { output: { extract: true, reason: 'earnings' }, meta: meta(0.001) };
  };

  const res = await gateUntriaged(db, { run, maxAgeDays: 7 });
  assert.deepEqual(res, { checked: 1, admitted: 1, cost_usd: 0.001 });
  assert.deepEqual(seen, ['Chipmaker beats earnings']);
  assert.deepEqual(
    (await db.query(`select id, triage from items order by id`)).rows,
    [
      { id: 'already-in', triage: 'in' },
      { id: 'fresh-cg', triage: 'in' },
      { id: 'null-date', triage: 'out' },
      { id: 'stale', triage: 'out' },
      { id: 'tg', triage: 'out' },
    ],
  );
}));

test('a no keeps the item out', () => withSchema('gate_no', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 's-rss', 'https://example.com/i1', 'Top 10 vacation spots', 'Beaches to visit this summer.', now() - interval '1 hour', 'out');
  `);
  const run: RunClaude = async () => ({ output: { extract: false, reason: 'travel listicle' }, meta: meta(0.001) });

  const res = await gateUntriaged(db, { run });
  assert.deepEqual(res, { checked: 1, admitted: 0, cost_usd: 0.001 });
  assert.equal((await db.query(`select triage from items where id = 'i1'`)).rows[0].triage, 'out');
  assert.deepEqual(
    (await db.query(`select step, prompt_version, subject_kind, output->>'extract' as extract from llm_calls`)).rows,
    [{ step: 'gate', prompt_version: WIDE_GATE_VERSION, subject_kind: 'item', extract: 'false' }],
  );
}));

test('failed wide gate calls do not admit and stop after 3 attempts', () => withSchema('gate_retries', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 's-rss', 'https://example.com/i1', 'Senate hearing', 'AI chip export controls.', now() - interval '1 hour', 'out');
  `);
  let calls = 0;
  const run: RunClaude = async () => {
    calls++;
    return { output: null, meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0, error: 'overloaded' } };
  };

  for (let i = 0; i < 4; i++) {
    const res = await gateUntriaged(db, { run });
    assert.equal(res.admitted, 0);
  }
  assert.equal(calls, 3);
  assert.equal((await db.query(`select triage from items where id = 'i1'`)).rows[0].triage, 'out');
}));

test('pipelineOnce gates unmatched items before fetching full text and includes gate cost', () => withSchema('gate_pipeline', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('unmatched', 's-rss', 'https://example.com/unmatched', 'Jensen Huang testifies before Senate on AI chip exports',
       'Short headline.', now() - interval '1 hour', 'out');
  `);
  const fetched: string[] = [];
  const run: RunClaude = async (req) => {
    if (req.model === 'haiku') return { output: { extract: true, reason: 'chip export policy' }, meta: meta(0.002) };
    return { output: { claims: [], links: [] }, meta: meta(0.01) };
  };

  const sum = await pipelineOnce(db, {
    run,
    streams: false,
    context: false,
    maxAgeDays: 7,
    lookUp: async (url) => {
      fetched.push(url);
      return { outcome: 'found', text: 'Full Senate testimony text about AI chip exports. '.repeat(20), image: null };
    },
  });
  assert.deepEqual(fetched, ['https://example.com/unmatched']);
  assert.equal(sum.episodes, 1);
  assert.equal(sum.calls, 1);
  assert.ok(Math.abs(sum.cost_usd - 0.012) < 1e-9, `expected 0.012, got ${sum.cost_usd}`);
}));

test('gateUntriaged gates with the given concurrency', () => withSchema('gate_concurrent', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1)`);
  for (let n = 0; n < 6; n++) {
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage) values ($1, 's-rss', $2, $3, 'body', now() - interval '1 hour', 'out')`,
      [`i${n}`, `https://example.com/${n}`, `Headline ${n}`],
    );
  }
  let inFlight = 0;
  let max = 0;
  const run: RunClaude = async () => {
    max = Math.max(max, ++inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    return { output: { extract: true, reason: 'x' }, meta: meta(0.001) };
  };

  const res = await gateUntriaged(db, { run, concurrency: 3 });
  assert.equal(max, 3);
  assert.deepEqual(res, { checked: 6, admitted: 6, cost_usd: 0.006 });
}));

test('a stored gate-v2 decision does not satisfy gate-v3', () => withSchema('gate_version_bump', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 's-rss', 'https://example.com/i1', 'Fed holds', 'Rates unchanged.', now() - interval '1 hour', 'out');
    insert into llm_calls (item_id, subject_kind, subject_id, step, prompt_version, model, input, output)
      values ('i1', 'item', 'i1', 'gate', 'gate-v2', 'haiku', 'x', '{"extract":true,"reason":"old"}');
  `);
  let calls = 0;
  const run: RunClaude = async () => {
    calls++;
    return { output: { extract: false, reason: 'no' }, meta: meta(0.001) };
  };
  assert.deepEqual(await gateUntriaged(db, { run }), { checked: 1, admitted: 0, cost_usd: 0.001 });
  assert.equal(calls, 1);
}));

test('gateUntriaged wide-gates high-like and seed X posts while skipping low-like and short X noise', () => withSchema('gate_x_selective', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into x_accounts (handle, name, origin, status) values
      ('vip', 'VIP Person', 'seed', 'active'),
      ('crowd1', 'Crowd One', 'auto', 'active');
    insert into items (id, source_id, url, title, body, published_at, triage, x_handle, likes) values
      ('x-vip', 'x', 'https://x.com/vip/status/1', 'VIP Person on X', 'Stablecoin rails are replacing correspondent banking across emerging markets.', now() - interval '1 hour', 'out', 'vip', 2),
      ('x-hot', 'x', 'https://x.com/crowd1/status/2', 'Crowd One on X', 'Perp DEX funding just flipped deeply negative while spot bids keep absorbing.', now() - interval '2 hours', 'out', 'crowd1', 45),
      ('x-low', 'x', 'https://x.com/crowd1/status/3', 'Crowd One on X', 'Random low-engagement post that is long enough to pass length check.', now() - interval '3 hours', 'out', 'crowd1', 5),
      ('x-short', 'x', 'https://x.com/vip/status/4', 'VIP Person on X', 'gm everyone', now() - interval '1 hour', 'out', 'vip', 500);
  `);
  const seen: string[] = [];
  const run: RunClaude = async (req) => {
    seen.push(/Body: (.*)/.exec(req.user)![1]);
    return { output: { extract: true, reason: 'market opinion' }, meta: meta(0.001) };
  };

  const res = await gateUntriaged(db, { run });
  assert.deepEqual(res, { checked: 2, admitted: 2, cost_usd: 0.002 });
  assert.equal(seen.length, 2);
  assert.deepEqual(
    (await db.query(`select id, triage from items order by id`)).rows,
    [
      { id: 'x-hot', triage: 'in' },
      { id: 'x-low', triage: 'out' },
      { id: 'x-short', triage: 'out' },
      { id: 'x-vip', triage: 'in' },
    ],
  );
}));
