import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_X_DAILY_MAX, estimateCost, topicPassRanToday, xBudget } from '../src/x/budget.ts';
import { DEFAULT_X_MONTHLY_MAX, pollX, type Reader } from '../src/x/read.ts';
import { withSchema } from './schema.ts';

function rawRow(id: string, handle: string, createdAt: Date) {
  return {
    type: 'tweet',
    id,
    url: `https://x.com/${handle}/status/${id}`,
    text: `post ${id}`,
    createdAt: createdAt.toUTCString(),
    isRetweet: false,
    isReply: false,
    isQuote: false,
    retweeted_tweet: null,
    quoted_tweet: null,
    author: { userName: handle },
  };
}

const seedX = async (db: Parameters<Parameters<typeof withSchema>[1]>[0]) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)`);
  await db.query(
    `insert into entities (id, type, name, meta)
     values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`,
  );
};

test('defaults give 3437 items a day and 62500 items a month', () => {
  assert.equal(DEFAULT_X_DAILY_MAX, 4000);
  assert.equal(DEFAULT_X_MONTHLY_MAX, 62500);
  const b = xBudget({});
  assert.deepEqual(b, {
    dailyItems: 3437,
    readerShare: 0.7,
    usdPer1k: 0.16,
    dailyUsd: 0.55,
  });
});

test('FIBER_X_DAILY_MAX still caps when lower', () => {
  assert.equal(xBudget({ FIBER_X_DAILY_MAX: '1000' }).dailyItems, 1000);
  assert.equal(xBudget({ FIBER_X_DAILY_MAX: '0' }).dailyItems, 0);
  assert.equal(xBudget({ FIBER_X_DAILY_USD: '10' }).dailyItems, 4000);
  assert.equal(xBudget({ FIBER_X_DAILY_USD: '0' }).dailyItems, 0);
  assert.equal(xBudget({ FIBER_X_DAILY_USD: '0.20', FIBER_X_USD_PER_1K: '0.20' }).dailyItems, 1000);
});

test('xBudget falls back to defaults on invalid or negative env values', () => {
  assert.deepEqual(
    xBudget({
      FIBER_X_DAILY_USD: '-1',
      FIBER_X_USD_PER_1K: '0',
      FIBER_X_DAILY_MAX: '-5',
    }),
    { dailyItems: 3437, readerShare: 0.7, usdPer1k: 0.16, dailyUsd: 0.55 },
  );
  assert.deepEqual(
    xBudget({
      FIBER_X_DAILY_USD: 'nope',
      FIBER_X_USD_PER_1K: 'Infinity',
      FIBER_X_DAILY_MAX: '1.5',
    }),
    { dailyItems: 3437, readerShare: 0.7, usdPer1k: 0.16, dailyUsd: 0.55 },
  );
});

test('estimateCost rounds to 6 decimals', () => {
  assert.equal(estimateCost(50, 0.16), 0.008);
  assert.equal(estimateCost(4, 0.16), 0.00064);
  assert.equal(estimateCost(0, 0.16), 0);
  assert.equal(estimateCost(1, 0.3333333), 0.000333);
});

test('topicPassRanToday checks UTC midnight boundary', () => withSchema('x_budget_topic_ran', async (db) => {
  const nowMs = Date.parse('2026-12-11T12:00:00Z');
  assert.equal(await topicPassRanToday(db, nowMs), false);

  // Yesterday's topic run does not count for today.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ('2026-12-10T23:59:59Z', 'test-actor', array['topic:btc'], '2026-12-09T23:59:59Z', 10, 0.0016, null, 'topic')`,
  );
  assert.equal(await topicPassRanToday(db, nowMs), false);

  // A fresh run today does not count as a topic pass.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ('2026-12-11T01:00:00Z', 'test-actor', array['ann'], '2026-12-11T00:00:00Z', 10, 0.0016, null, 'fresh')`,
  );
  assert.equal(await topicPassRanToday(db, nowMs), false);

  // Today's topic run unlocks the rest of the daily cap.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ('2026-12-11T00:00:00Z', 'test-actor', array['topic:btc'], '2026-12-10T00:00:00Z', 10, 0.0016, null, 'topic')`,
  );
  assert.equal(await topicPassRanToday(db, nowMs), true);
}));

test('reader stops at 70% before the topic pass and resumes after it', () => withSchema('x_budget_reader_share', async (db) => {
  await seedX(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  // Seed 2,350 fresh items already spent today.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ('2026-12-11T01:00:00Z', 'test-actor', array['ann'], '2026-12-11T00:00:00Z', 2350, 0.376, null, 'fresh')`,
  );

  let seq = 0;
  const read: Reader = async (_handles, _since, maxItems) => {
    const count = Math.min(50, maxItems);
    const rows = Array.from({ length: count }, () => {
      seq++;
      return rawRow(`p-${seq}`, 'ann', new Date(nowMs - seq * 1000));
    });
    return { raw: rows, cost_usd: null };
  };

  const beforeTopic = await pollX(db, { read, now: () => nowMs, env: {} });
  assert.equal(beforeTopic.capped, true);
  assert.ok(beforeTopic.stored <= 55, `expected <= 55 stored, got ${beforeTopic.stored}`);

  const totalBefore: number = (await db.query(
    `select coalesce(sum(items), 0)::int as n from x_runs where started_at >= '2026-12-11T00:00:00Z'`,
  )).rows[0].n;
  assert.ok(totalBefore <= 2405, `expected total items today <= 2405, got ${totalBefore}`);
  assert.equal(totalBefore, 2405);

  // Another poll before topic pass makes zero reader calls.
  let blockedCalls = 0;
  const blocked = await pollX(db, {
    read: async () => { blockedCalls++; return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-11T12:01:00Z'),
    env: {},
  });
  assert.equal(blockedCalls, 0);
  assert.equal(blocked.capped, true);

  // Insert today's topic pass run -> next pollX may read up to 3437 total.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ('2026-12-11T12:05:00Z', 'test-actor', array['topic:btc'], '2026-12-10T12:05:00Z', 50, 0.008, null, 'topic')`,
  );

  const afterTopic = await pollX(db, { read, now: () => Date.parse('2026-12-11T12:10:00Z'), env: {} });
  assert.equal(afterTopic.capped, true);
  assert.equal(afterTopic.stored, 3437 - 2455);

  const totalAfter: number = (await db.query(
    `select coalesce(sum(items), 0)::int as n from x_runs where started_at >= '2026-12-11T00:00:00Z'`,
  )).rows[0].n;
  assert.equal(totalAfter, 3437);
}));

test('today’s spend survives a restart', () => withSchema('x_budget_restart', async (db) => {
  await seedX(db);
  const env = { FIBER_X_DAILY_MAX: '100', FIBER_X_RUN_MAX: '50' }; // 70% share = 70 items

  // Process 1 reads 40 items and completes.
  const t1 = Date.parse('2026-12-11T10:00:00Z');
  const r1 = await pollX(db, {
    read: async () => ({
      raw: Array.from({ length: 40 }, (_, i) => rawRow(`r1-${i}`, 'ann', new Date(t1 - (i + 1) * 1000))),
      cost_usd: null,
    }),
    now: () => t1,
    env,
  });
  assert.deepEqual(r1, { runs: 1, stored: 40, dropped: 0, capped: false });

  // Process 2 (fresh pollX call) reads remaining 30 items from DB spend and caps at 70.
  const t2 = Date.parse('2026-12-11T11:00:00Z');
  const seenMax: number[] = [];
  const r2 = await pollX(db, {
    read: async (_handles, _since, maxItems) => {
      seenMax.push(maxItems);
      return {
        raw: Array.from({ length: maxItems }, (_, i) => rawRow(`r2-${i}`, 'ann', new Date(t2 - (i + 1) * 1000))),
        cost_usd: null,
      };
    },
    now: () => t2,
    env,
  });
  assert.deepEqual(seenMax, [30]);
  assert.equal(r2.stored, 30);
  assert.equal(r2.capped, true);

  // Process 3 sees 70/70 used and makes zero calls.
  let p3Calls = 0;
  const r3 = await pollX(db, {
    read: async () => { p3Calls++; return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env,
  });
  assert.equal(p3Calls, 0);
  assert.equal(r3.capped, true);
}));

test('x_runs.cost_usd is the estimate', () => withSchema('x_budget_cost_estimate', async (db) => {
  await seedX(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  // floor(72 * 0.7) = 50 -> exactly one run of 50 items with cost_usd: null -> 0.008.
  await pollX(db, {
    read: async () => ({
      raw: Array.from({ length: 50 }, (_, i) => rawRow(`c-${i}`, 'ann', new Date(nowMs - (i + 1) * 1000))),
      cost_usd: null,
    }),
    now: () => nowMs,
    env: { FIBER_X_DAILY_MAX: '72' },
  });

  const rows = (await db.query(`select items, cost_usd::float8 as cost_usd from x_runs`)).rows;
  assert.deepEqual(rows, [{ items: 50, cost_usd: 0.008 }]);

  // Next UTC day: custom FIBER_X_USD_PER_1K is used when reader returns cost_usd: null,
  // and a reader-provided cost_usd is preserved when non-null.
  const day2Ms = Date.parse('2026-12-12T12:00:00Z');
  await pollX(db, {
    read: async () => ({
      raw: Array.from({ length: 10 }, (_, i) => rawRow(`c2-${i}`, 'ann', new Date(day2Ms - (i + 1) * 1000))),
      cost_usd: null,
    }),
    now: () => day2Ms,
    env: { FIBER_X_USD_PER_1K: '0.25' },
  });
  await pollX(db, {
    read: async () => ({
      raw: [rawRow('c3-0', 'ann', new Date(day2Ms - 500))],
      cost_usd: 0.0123,
    }),
    now: () => day2Ms + 60_000,
    env: {},
  });

  const day2Rows = (await db.query(
    `select items, cost_usd::float8 as cost_usd from x_runs where started_at >= '2026-12-12T00:00:00Z' order by id`,
  )).rows;
  assert.deepEqual(day2Rows, [
    { items: 10, cost_usd: 0.0025 },
    { items: 1, cost_usd: 0.0123 },
  ]);
}));
