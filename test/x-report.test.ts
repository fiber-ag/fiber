import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { syncSeeds } from '../src/x/crowd.ts';
import { formatXReport, sampleRecentPosts, xReport } from '../src/x/report.ts';
import { withSchema } from './schema.ts';

const seedSources = async (db: Parameters<Parameters<typeof withSchema>[1]>[0]) => {
  await db.query(
    `insert into sources (id, kind, url, tier) values
      ('x', 'x', 'https://x.com', 2),
      ('rss-1', 'rss', 'https://example.com/feed', 1)`,
  );
};

test('xReport sums runs per day and posts per person', () => withSchema('x_report_basic', async (db) => {
  await seedSources(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "@Ann"}'::jsonb),
      ('p:bob', 'person', 'Bob Ross', '{"follow": true, "x_handle": "bob"}'::jsonb),
      ('p:cara', 'person', 'Cara Mia', '{"follow": true, "x_handle": "cara"}'::jsonb),
      ('p:dan', 'person', 'Dan Unfollowed', '{"follow": false, "x_handle": "dan"}'::jsonb),
      ('p:no-handle', 'person', 'No Handle', '{"follow": true}'::jsonb)`,
  );

  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at) values
      ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T18:00:00Z'),
      ('bob', 'Bob Ross', 'p:bob', 'seed', '2026-12-10T09:00:00Z'),
      ('cara', 'Cara Mia', 'p:cara', 'seed', null)`,
  );

  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error) values
      ('2026-12-11T10:00:00Z', 'actor-a', array['ann', 'bob'], '2026-12-11T09:00:00Z', 3, 0.01, null),
      ('2026-12-11T14:00:00Z', 'actor-a', array['ann', 'bob'], '2026-12-11T10:00:00Z', 2, 0.02, null)`,
  );

  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('x-1', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'post 1', '2026-12-11T11:00:00Z', 'in', 'p:ann'),
      ('x-2', 'x', 'https://x.com/ann/status/2', 'Ann Lee on X', 'post 2', '2026-12-11T15:00:00Z', 'out', 'p:ann'),
      ('x-old', 'x', 'https://x.com/ann/status/0', 'Ann Lee on X', 'old post', '2026-12-01T10:00:00Z', 'in', 'p:ann'),
      ('rss-item', 'rss-1', 'https://example.com/1', 'Article', 'body', '2026-12-11T12:00:00Z', 'in', 'p:ann')`,
  );

  const now = () => Date.parse('2026-12-12T12:00:00Z');
  const rep = await xReport(db, 7, { now, env: {} });

  assert.equal(rep.per_day.length, 1);
  assert.deepEqual(rep.per_day[0], {
    day: '2026-12-11',
    runs: 2,
    errors: 0,
    items: 5,
    cost_usd: 0.03,
    estimated: false,
  });

  assert.deepEqual(rep.capped_days, []);

  assert.deepEqual(rep.per_person, [
    { entity_id: 'p:ann', handle: 'ann', name: 'Ann Lee', stored: 2, newest_at: new Date('2026-12-11T18:00:00Z') },
    { entity_id: 'p:bob', handle: 'bob', name: 'Bob Ross', stored: 0, newest_at: new Date('2026-12-10T09:00:00Z') },
    { entity_id: 'p:cara', handle: 'cara', name: 'Cara Mia', stored: 0, newest_at: null },
  ]);
}));

test('xReport includes auto accounts with handle fallback and excludes removed accounts', () => withSchema('x_report_crowd', async (db) => {
  await seedSources(db);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status, newest_at) values
      ('auto_named', 'Auto Named', null, 'auto', 'active', '2026-12-11T12:00:00Z'),
      ('auto_bare', null, null, 'auto', 'dormant', null),
      ('gone', 'Gone User', null, 'auto', 'removed', '2026-12-11T12:00:00Z')`,
  );
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, x_handle) values
      ('x-a1', 'x', 'https://x.com/auto_named/status/1', 'Auto Named on X', 'post 1', '2026-12-11T11:00:00Z', 'in', 'auto_named'),
      ('x-g1', 'x', 'https://x.com/gone/status/1', 'Gone User on X', 'post 1', '2026-12-11T11:00:00Z', 'in', 'gone')`,
  );

  const now = () => Date.parse('2026-12-12T12:00:00Z');
  const rep = await xReport(db, 7, { now, env: {} });
  assert.deepEqual(rep.per_person, [
    { entity_id: null, handle: 'auto_named', name: 'Auto Named', stored: 1, newest_at: new Date('2026-12-11T12:00:00Z') },
    { entity_id: null, handle: 'auto_bare', name: 'auto_bare', stored: 0, newest_at: null },
  ]);
}));

test('xReport estimates cost when all runs on a day have null cost, counts errors, and honors window', () => withSchema('x_report_est', async (db) => {
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error) values
      ('2026-12-12T08:00:00Z', 'actor-a', array['ann'], '2026-12-12T07:00:00Z', 50, null, null),
      ('2026-12-12T09:00:00Z', 'actor-a', array['ann'], '2026-12-12T08:00:00Z', 0, null, 'Apify HTTP 500'),
      ('2026-12-12T10:00:00Z', 'actor-a', array['ann'], '2026-12-12T09:00:00Z', 50, null, null),
      ('2026-12-11T10:00:00Z', 'actor-a', array['ann'], '2026-12-11T09:00:00Z', 10, 0.05, null),
      ('2026-12-11T11:00:00Z', 'actor-a', array['ann'], '2026-12-11T10:00:00Z', 20, null, 'timeout'),
      ('2026-12-01T10:00:00Z', 'actor-a', array['ann'], '2026-12-01T09:00:00Z', 999, 0.99, null)`,
  );

  const now = () => Date.parse('2026-12-12T12:00:00Z');
  const rep = await xReport(db, 7, { now, env: {} });

  assert.deepEqual(rep.per_day, [
    { day: '2026-12-12', runs: 3, errors: 1, items: 100, cost_usd: 0.016, estimated: true },
    { day: '2026-12-11', runs: 2, errors: 1, items: 30, cost_usd: 0.05, estimated: false },
  ]);

  const custom = await xReport(db, 7, { now, env: { FIBER_X_USD_PER_1K: '0.2' } });
  assert.equal(custom.per_day[0].cost_usd, 0.02);
  assert.equal(custom.per_day[0].estimated, true);

  // Invalid FIBER_X_USD_PER_1K falls back to default rate from xBudget; legacy FIBER_X_USD_PER_ITEM is ignored.
  const fallback = await xReport(db, 7, { now, env: { FIBER_X_USD_PER_1K: '-1', FIBER_X_USD_PER_ITEM: '0.0005' } });
  assert.equal(fallback.per_day[0].cost_usd, 0.016);
}));

test('xReport detects capped_days from FIBER_X_DAILY_MAX', () => withSchema('x_report_cap', async (db) => {
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error) values
      ('2026-12-12T01:00:00Z', 'actor-a', array['ann'], '2026-12-12T00:00:00Z', 2000, null, null),
      ('2026-12-12T02:00:00Z', 'actor-a', array['ann'], '2026-12-12T01:00:00Z', 1437, null, null),
      ('2026-12-11T01:00:00Z', 'actor-a', array['ann'], '2026-12-11T00:00:00Z', 3436, null, null),
      ('2026-12-10T01:00:00Z', 'actor-a', array['ann'], '2026-12-10T00:00:00Z', 100, null, null)`,
  );

  const now = () => Date.parse('2026-12-12T12:00:00Z');
  const def = await xReport(db, 7, { now, env: {} });
  assert.deepEqual(def.capped_days, ['2026-12-12']);

  const lowered = await xReport(db, 7, { now, env: { FIBER_X_DAILY_MAX: '100' } });
  assert.deepEqual(lowered.capped_days, ['2026-12-12', '2026-12-11', '2026-12-10']);

  await assert.rejects(
    () => xReport(db, 7, { now, env: { FIBER_X_DAILY_MAX: 'nope' } }),
    /FIBER_X_DAILY_MAX/,
  );
}));

test('sampleRecentPosts returns up to 5 random followed people with last-24h X URLs and formatXReport renders compactly', () => withSchema('x_report_sample', async (db) => {
  await seedSources(db);
  for (let i = 1; i <= 7; i++) {
    await db.query(
      `insert into entities (id, type, name, meta) values ($1, 'person', $2, $3::jsonb)`,
      [`p:u${i}`, `User ${i}`, JSON.stringify({ follow: true, x_handle: `User${i}` })],
    );
  }
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:unfollowed', 'person', 'Not Followed', '{"follow": false, "x_handle": "nope"}'::jsonb)`,
  );
  await syncSeeds(db);

  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('x-1', 'x', 'https://x.com/user1/status/1', 'User 1 on X', 'recent 1', '2026-12-12T11:00:00Z', 'in', 'p:u1'),
      ('x-2', 'x', 'https://x.com/user1/status/2', 'User 1 on X', 'recent 2', '2026-12-12T06:00:00Z', 'out', 'p:u1'),
      ('x-old', 'x', 'https://x.com/user1/status/0', 'User 1 on X', 'older than 24h', '2026-12-11T10:00:00Z', 'in', 'p:u1'),
      ('rss-1', 'rss-1', 'https://example.com/u1', 'Article', 'not x', '2026-12-12T11:30:00Z', 'in', 'p:u1')`,
  );

  const now = () => Date.parse('2026-12-12T12:00:00Z');
  // Deterministic random always returning 0 keeps shuffle predictable while exercising sampling.
  const sample = await sampleRecentPosts(db, 5, 24, { now, random: () => 0 });
  assert.equal(sample.length, 5);
  assert.equal(new Set(sample.map((s) => s.entity_id)).size, 5);
  assert.ok(sample.every((s) => s.entity_id !== 'p:unfollowed'));

  // Request all 7 to assert u1's URLs specifically regardless of shuffle order.
  const all = await sampleRecentPosts(db, 10, 24, { now, random: () => 0.5 });
  assert.equal(all.length, 7);
  const u1 = all.find((s) => s.entity_id === 'p:u1');
  assert.deepEqual(u1, {
    entity_id: 'p:u1',
    handle: 'user1',
    urls: ['https://x.com/user1/status/1', 'https://x.com/user1/status/2'],
  });
  const u2 = all.find((s) => s.entity_id === 'p:u2');
  assert.deepEqual(u2, { entity_id: 'p:u2', handle: 'user2', urls: [] });

  const rep = await xReport(db, 7, { now, env: {} });
  const text = formatXReport(rep, all.slice(0, 5), 7);
  assert.match(text, /x report, last 7 d/);
  assert.match(text, /coverage: 7 followed/);
  assert.match(text, /capped days: none/);
  assert.match(text, /apify usage: not checked yet/);
  assert.match(text, /sample \(5 random followed, last 24h\)/);
}));

test('xReport returns the latest x_usage_checks row and formatXReport prints warning when set', () => withSchema('x_report_usage_check', async (db) => {
  await db.query(
    `insert into x_usage_checks (checked_at, cycle_start, actual_usd, estimated_usd, warning) values
       ('2026-12-11T08:00:00Z', '2026-12-01T00:00:00Z', 0.40, 0.50, null),
       ('2026-12-12T08:00:00Z', '2026-12-01T00:00:00Z', 1.30, 1.00, 'apify usage $1.3000 is more than 20% above estimate $1.0000; raise FIBER_X_USD_PER_1K')`,
  );

  const now = () => Date.parse('2026-12-12T12:00:00Z');
  const rep = await xReport(db, 7, { now, env: {} });
  assert.deepEqual(rep.usage_check, {
    checked_at: new Date('2026-12-12T08:00:00.000Z'),
    cycle_start: new Date('2026-12-01T00:00:00.000Z'),
    actual_usd: 1.3,
    estimated_usd: 1.0,
    warning: 'apify usage $1.3000 is more than 20% above estimate $1.0000; raise FIBER_X_USD_PER_1K',
  });

  const out = formatXReport(rep, [], 7);
  assert.match(
    out,
    /apify usage: \$1\.3000 actual vs \$1\.0000 estimated \(checked 2026-12-12T08:00:00\.000Z\) — WARNING: apify usage \$1\.3000 is more than 20% above estimate \$1\.0000; raise FIBER_X_USD_PER_1K/,
  );
}));

test('formatXReport prints per-day table, estimated/capped tags, coverage, and sample URLs', () => {
  const out = formatXReport(
    {
      per_day: [
        { day: '2026-12-12', runs: 4, errors: 1, items: 5000, cost_usd: 0.7, estimated: true },
        { day: '2026-12-11', runs: 2, errors: 0, items: 5, cost_usd: 0.03, estimated: false },
      ],
      per_person: [
        { entity_id: 'p:ann', handle: 'ann', name: 'Ann Lee', stored: 3, newest_at: new Date('2026-12-12T10:00:00Z') },
        { entity_id: 'p:bob', handle: 'bob', name: 'Bob Ross', stored: 0, newest_at: null },
      ],
      capped_days: ['2026-12-12'],
      usage_check: {
        checked_at: new Date('2026-12-12T09:00:00.000Z'),
        cycle_start: new Date('2026-12-01T00:00:00.000Z'),
        actual_usd: 0.5,
        estimated_usd: 0.48,
        warning: null,
      },
    },
    [
      { entity_id: 'p:ann', handle: 'ann', urls: ['https://x.com/ann/status/1'] },
      { entity_id: 'p:bob', handle: 'bob', urls: [] },
    ],
    7,
  );
  assert.match(out, /2026-12-12\s+4\s+1\s+5000\s+\$\s+0\.7000\s+\(est, capped\)/);
  assert.match(out, /2026-12-11\s+2\s+0\s+5\s+\$\s+0\.0300$/m);
  assert.match(out, /total\s+6\s+1\s+5005\s+\$\s+0\.7300\s+\(includes est\)/);
  assert.match(out, /coverage: 2 followed, 1 with cursor, 1 with posts \(3 stored, 1 with 0\)/);
  assert.match(out, /no cursor \(1\): @bob/);
  assert.match(out, /capped days: 2026-12-12/);
  assert.match(out, /apify usage: \$0\.5000 actual vs \$0\.4800 estimated \(checked 2026-12-12T09:00:00\.000Z\)$(?<!WARNING)/m);
  assert.ok(!out.includes('WARNING:'));
  assert.match(out, /@ann \(https:\/\/x\.com\/ann\) — 1 post\n    https:\/\/x\.com\/ann\/status\/1/);
  assert.match(out, /@bob \(https:\/\/x\.com\/bob\) — 0 posts/);
});

test('cli usage lists x report and runs x report end-to-end', () => withSchema('x_report_cli', async (db) => {
  const stdout = execFileSync(process.execPath, ['src/cli.ts'], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgres://localhost:5432/fiber_test' },
  });
  assert.match(stdout, /x report \[--days N\]/);

  await seedSources(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`,
  );
  await syncSeeds(db);
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error) values
      (now(), 'actor-a', array['ann'], now() - interval '1 hour', 10, null, null)`,
  );
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id) values
      ('x-cli-1', 'x', 'https://x.com/ann/status/99', 'Ann Lee on X', 'hello', now() - interval '1 hour', 'in', 'p:ann')`,
  );

  const schema: string = (await db.query('select current_schema() as s')).rows[0].s;
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  url.searchParams.set('options', `-csearch_path=${schema},public`);

  const reportOut = execFileSync(process.execPath, ['src/cli.ts', 'x', 'report', '--days', '7'], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: url.href, FIBER_X_USD_PER_1K: '', FIBER_X_DAILY_MAX: '' },
  });
  assert.match(reportOut, /x report, last 7 d/);
  assert.match(reportOut, /\$  0\.0016  \(est\)/);
  assert.match(reportOut, /apify usage: not checked yet/);
  assert.match(reportOut, /coverage: 1 followed, 0 with cursor, 1 with posts \(1 stored, 0 with 0\)/);
  assert.match(reportOut, /@ann \(https:\/\/x\.com\/ann\) — 1 post/);
  assert.match(reportOut, /https:\/\/x\.com\/ann\/status\/99/);
}));
