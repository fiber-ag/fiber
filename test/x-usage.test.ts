import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkApifyUsage } from '../src/x/usage.ts';
import { withSchema } from './schema.ts';

function usageResponse(actual: number, startAt = '2026-12-01T00:00:00.000Z', endAt = '2027-01-01T00:00:00.000Z') {
  return new Response(
    JSON.stringify({
      data: {
        usageCycle: { startAt, endAt },
        totalUsageCreditsUsdAfterVolumeDiscount: actual,
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('writes one row per day', () => withSchema('x_usage_daily', async (db) => {
  let calls = 0;
  let seenUrl = '';
  let seenAuth = '';
  const fakeFetch: typeof fetch = async (input, init) => {
    calls++;
    seenUrl = String(input);
    seenAuth = new Headers(init?.headers).get('authorization') ?? '';
    return usageResponse(0.5, '2026-12-01T00:00:00.000Z');
  };

  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
       ('2026-11-30T23:59:59Z', 'actor-a', array['ann'], '2026-11-30T00:00:00Z', 1000, 9.99, null, 'fresh'),
       ('2026-12-01T00:00:00Z', 'actor-a', array['ann'], '2026-12-01T00:00:00Z', 1000, 0.25, null, 'fresh'),
       ('2026-12-10T10:00:00Z', 'actor-a', array['ann'], '2026-12-10T09:00:00Z', 1000, 0.25, null, 'topic')`,
  );

  const day1 = Date.parse('2026-12-11T08:00:00Z');
  const first = await checkApifyUsage(db, {
    fetch: fakeFetch,
    now: () => day1,
    env: { APIFY_TOKEN: 'test-token-daily' },
  });

  assert.equal(calls, 1);
  assert.equal(seenUrl, 'https://api.apify.com/v2/users/me/usage/monthly');
  assert.equal(seenAuth, 'Bearer test-token-daily');
  assert.deepEqual(first, { actual: 0.5, estimated: 0.5, warning: null });

  // Second call on the same UTC day skips without fetching.
  const sameDay = await checkApifyUsage(db, {
    fetch: fakeFetch,
    now: () => Date.parse('2026-12-11T23:59:59Z'),
    env: { APIFY_TOKEN: 'test-token-daily' },
  });
  assert.equal(sameDay, null);
  assert.equal(calls, 1);

  const day1Rows = (await db.query(
    `select checked_at, cycle_start, actual_usd::float8 as actual_usd, estimated_usd::float8 as estimated_usd, warning
     from x_usage_checks order by checked_at asc`,
  )).rows;
  assert.deepEqual(day1Rows, [
    {
      checked_at: new Date('2026-12-11T08:00:00.000Z'),
      cycle_start: new Date('2026-12-01T00:00:00.000Z'),
      actual_usd: 0.5,
      estimated_usd: 0.5,
      warning: null,
    },
  ]);

  // Next UTC day runs again and inserts a second row.
  const nextDay = await checkApifyUsage(db, {
    fetch: fakeFetch,
    now: () => Date.parse('2026-12-12T00:00:00Z'),
    env: { APIFY_TOKEN: 'test-token-daily' },
  });
  assert.equal(calls, 2);
  assert.deepEqual(nextDay, { actual: 0.5, estimated: 0.5, warning: null });

  const count = (await db.query(`select count(*)::int as n from x_usage_checks`)).rows[0].n;
  assert.equal(count, 2);
}));

test('warns above 20%', () => withSchema('x_usage_warn', async (db) => {
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
       ('2026-12-05T10:00:00Z', 'actor-a', array['ann'], '2026-12-05T09:00:00Z', 5000, 0.60, null, 'fresh'),
       ('2026-12-06T10:00:00Z', 'actor-a', array['ann'], '2026-12-06T09:00:00Z', 2500, 0.40, null, 'topic')`,
  );

  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  try {
    const res = await checkApifyUsage(db, {
      fetch: async () => usageResponse(1.30, '2026-12-01T00:00:00.000Z'),
      now: () => Date.parse('2026-12-11T12:00:00Z'),
      env: { APIFY_TOKEN: 'test-token-warn' },
    });

    const expectedWarning = 'apify usage $1.3000 is more than 20% above estimate $1.0000; raise FIBER_X_USD_PER_1K';
    assert.deepEqual(res, { actual: 1.3, estimated: 1.0, warning: expectedWarning });
    assert.ok(logged.some((line) => line.includes(expectedWarning)), `expected warning in logs: ${JSON.stringify(logged)}`);

    const row = (await db.query(
      `select actual_usd::float8 as actual_usd, estimated_usd::float8 as estimated_usd, warning from x_usage_checks`,
    )).rows[0];
    assert.deepEqual(row, { actual_usd: 1.3, estimated_usd: 1.0, warning: expectedWarning });
  } finally {
    console.log = origLog;
  }
}));

test('no warning within 20%', () => withSchema('x_usage_ok', async (db) => {
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
       ('2026-12-05T10:00:00Z', 'actor-a', array['ann'], '2026-12-05T09:00:00Z', 5000, 1.00, null, 'fresh')`,
  );

  // Exactly 20% above estimate (1.20 vs 1.00) does not warn.
  const atBoundary = await checkApifyUsage(db, {
    fetch: async () => usageResponse(1.20, '2026-12-01T00:00:00.000Z'),
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { APIFY_TOKEN: 'test-token-ok' },
  });
  assert.deepEqual(atBoundary, { actual: 1.2, estimated: 1.0, warning: null });

  // Under estimate also does not warn on the next UTC day.
  const under = await checkApifyUsage(db, {
    fetch: async () => usageResponse(0.85, '2026-12-01T00:00:00.000Z'),
    now: () => Date.parse('2026-12-12T12:00:00Z'),
    env: { APIFY_TOKEN: 'test-token-ok' },
  });
  assert.deepEqual(under, { actual: 0.85, estimated: 1.0, warning: null });

  const warnings = (await db.query(`select warning from x_usage_checks order by checked_at asc`)).rows;
  assert.deepEqual(warnings, [{ warning: null }, { warning: null }]);
}));

test('token never appears in a thrown error', () => withSchema('x_usage_redact', async (db) => {
  const secret = 'apify_api_SUPER_SECRET_TOKEN_987654321';
  const longBody = `invalid credentials for ${secret} ` + 'x'.repeat(400) + secret;

  await assert.rejects(
    () =>
      checkApifyUsage(db, {
        fetch: async () => new Response(longBody, { status: 401 }),
        now: () => Date.parse('2026-12-11T12:00:00Z'),
        env: { APIFY_TOKEN: secret },
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /401/);
      assert.ok(!err.message.includes(secret), 'token leaked in HTTP error');
      assert.match(err.message, /\[redacted\]/);
      // Body snippet capped at 200 chars.
      const bodyPart = err.message.split(': ').slice(1).join(': ');
      assert.ok(bodyPart.length <= 200, `snippet too long: ${bodyPart.length}`);
      return true;
    },
  );

  // Also redact if fetch itself rejects with a message containing the token.
  await assert.rejects(
    () =>
      checkApifyUsage(db, {
        fetch: async () => {
          throw new Error(`network failure with ${secret}`);
        },
        now: () => Date.parse('2026-12-11T12:00:00Z'),
        env: { APIFY_TOKEN: secret },
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(secret), 'token leaked in fetch error');
      assert.match(err.message, /\[redacted\]/);
      return true;
    },
  );

  // Failures never insert a row into x_usage_checks.
  const count = (await db.query(`select count(*)::int as n from x_usage_checks`)).rows[0].n;
  assert.equal(count, 0);
}));

test('skips without fetching when APIFY_TOKEN is missing', () => withSchema('x_usage_no_token', async (db) => {
  let called = false;
  const res = await checkApifyUsage(db, {
    fetch: async () => {
      called = true;
      return usageResponse(0.5);
    },
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: {},
  });
  assert.equal(res, null);
  assert.equal(called, false);
  const count = (await db.query(`select count(*)::int as n from x_usage_checks`)).rows[0].n;
  assert.equal(count, 0);
}));
