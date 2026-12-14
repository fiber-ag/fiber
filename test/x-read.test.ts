import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollOnce } from '../src/poll.ts';
import { itemId } from '../src/rss.ts';
import { apifyReader, buildQuery, chunkBatches, pollX, type Reader } from '../src/x/read.ts';
import { withSchema } from './schema.ts';

type RawRowOpts = {
  id: string;
  handle: string;
  text: string;
  createdAt: string;
  isRetweet?: boolean;
  isReply?: boolean;
  isQuote?: boolean;
  quotedUrl?: string | null;
  likeCount?: number;
  authorName?: string;
  authorFollowers?: number;
  authorAutomated?: boolean;
  authorCreatedAt?: string;
};

function rawRow(o: RawRowOpts) {
  return {
    type: 'tweet',
    id: o.id,
    url: `https://x.com/${o.handle}/status/${o.id}`,
    text: o.text,
    createdAt: o.createdAt,
    isRetweet: o.isRetweet ?? false,
    isReply: o.isReply ?? false,
    isQuote: o.isQuote ?? false,
    retweeted_tweet: o.isRetweet ? { id: 'rt-src' } : null,
    quoted_tweet: o.isQuote && o.quotedUrl ? { url: o.quotedUrl, text: 'quoted text that must not appear' } : null,
    likeCount: o.likeCount,
    author: {
      userName: o.handle,
      name: o.authorName,
      followers: o.authorFollowers,
      isAutomated: o.authorAutomated,
      createdAt: o.authorCreatedAt,
    },
  };
}

const seedXSource = async (db: Parameters<Parameters<typeof withSchema>[1]>[0]) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)`);
};

test("a followed person's post becomes an item with its author", () => withSchema('x_read_basic', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "@Ann"}'::jsonb),
      ('cg:bitcoin', 'asset', 'Bitcoin', '{}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
      ('p:ann', 'Ann Lee', 'word_ci'),
      ('cg:bitcoin', 'Bitcoin', 'word_ci')`,
  );

  const now = () => Date.parse('2026-12-11T12:00:00Z');
  const read: Reader = async () => ({
    raw: [
      rawRow({ id: '101', handle: 'Ann', text: 'Bitcoin is breaking out today.', createdAt: 'Fri Dec 11 11:30:00 +0000 2026' }),
      rawRow({ id: '102', handle: 'ann', text: 'Good morning everyone, nice coffee.', createdAt: 'Fri Dec 11 11:20:00 +0000 2026' }),
      rawRow({
        id: '103', handle: 'ann', text: 'Important point on Bitcoin.', createdAt: 'Fri Dec 11 11:10:00 +0000 2026',
        isQuote: true, quotedUrl: 'https://x.com/other/status/5',
      }),
      rawRow({ id: '104', handle: 'stranger', text: 'Bitcoin from unfollowed user.', createdAt: 'Fri Dec 11 11:05:00 +0000 2026' }),
    ],
    cost_usd: null,
  });

  const res = await pollX(db, { read, now, env: {} });
  assert.deepEqual(res, { runs: 1, stored: 3, dropped: 1, capped: false });

  const items = (await db.query(`select id, source_id, author_id, url, title, body, triage from items order by url`)).rows;
  assert.equal(items.length, 3);

  // Mixed-case handle 'Ann' is lowercased in item URL and item id.
  const btc = items.find((r) => r.id === itemId('https://x.com/ann/status/101'));
  assert.ok(btc);
  assert.equal(btc.url, 'https://x.com/ann/status/101');
  assert.equal(btc.source_id, 'x');
  assert.equal(btc.author_id, 'p:ann');
  assert.equal(btc.title, 'Ann Lee on X');
  assert.equal(btc.triage, 'in');

  // Off-topic post by a followed person whose own name is an alias must still triage 'out' (no publisher entity / title self-match).
  const coffee = items.find((r) => r.id === itemId('https://x.com/ann/status/102'));
  assert.equal(coffee.source_id, 'x');
  assert.equal(coffee.author_id, 'p:ann');
  assert.equal(coffee.triage, 'out');

  const quote = items.find((r) => r.id === itemId('https://x.com/ann/status/103'));
  assert.equal(quote.author_id, 'p:ann');
  assert.equal(quote.triage, 'in');
  assert.ok(quote.body.includes('https://x.com/other/status/5'));
  assert.ok(quote.body.includes('[Quoting '));

  const mentions = (await db.query(`select item_id, entity_id from item_mentions order by item_id`)).rows;
  assert.deepEqual(mentions.filter((m) => m.item_id === coffee.id), []);
  assert.deepEqual(mentions.filter((m) => m.item_id === btc.id), [{ item_id: btc.id, entity_id: 'cg:bitcoin' }]);

  const runs = (await db.query(`select items, cost_usd, error from x_runs`)).rows;
  assert.deepEqual(runs, [{ items: 4, cost_usd: '0.00064', error: null }]);
}));

test('retweets and replies store nothing', () => withSchema('x_read_drop', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`);

  const read: Reader = async () => ({
    raw: [
      rawRow({ id: '201', handle: 'ann', text: 'RT @bob: hi', createdAt: 'Fri Dec 11 11:00:00 +0000 2026', isRetweet: true }),
      rawRow({ id: '202', handle: 'ann', text: '@bob agreed', createdAt: 'Fri Dec 11 11:01:00 +0000 2026', isReply: true }),
    ],
    cost_usd: null,
  });

  const res = await pollX(db, { read, now: () => Date.parse('2026-12-11T12:00:00Z'), env: {} });
  assert.deepEqual(res, { runs: 1, stored: 0, dropped: 2, capped: false });
  assert.equal((await db.query(`select count(*)::int as n from items`)).rows[0].n, 0);
}));

test("a new person's first read is the last 7 days", () => withSchema('x_read_first_7d', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  const calls: { since: Date; until: Date | undefined; cursorBefore: Date | null; backfilledBefore: Date | null }[] = [];
  const read: Reader = async (_handles, since, _maxItems, until) => {
    const row = (await db.query(`select newest_at, backfilled_to from x_accounts where handle = 'ann'`)).rows[0];
    calls.push({ since, until, cursorBefore: row?.newest_at ?? null, backfilledBefore: row?.backfilled_to ?? null });
    return { raw: [], cost_usd: null };
  };

  await pollX(db, { read, now: () => Date.parse('2026-12-11T00:00:00Z'), env: {} });

  // First reader call is the newest 7 days with no until.
  assert.deepEqual(calls[0].since, new Date('2026-12-04T00:00:00Z'));
  assert.equal(calls[0].until, undefined);
  assert.equal(calls[0].cursorBefore, null);
  assert.equal(calls[0].backfilledBefore, null);

  // Completing the first fresh window sets newest_at (now - 15m) and backfilled_to = window's since before backfill begins.
  assert.deepEqual(calls[1].cursorBefore, new Date('2026-12-10T23:45:00Z'));
  assert.deepEqual(calls[1].backfilledBefore, new Date('2026-12-04T00:00:00Z'));
}));

test('fresh reads come before backfill', () => withSchema('x_read_fresh_before_backfill', async (db) => {
  await seedXSource(db);
  // 16 people -> 2 fresh batches: 15 new people (batch 1) + 1 existing person needing backfill (batch 2).
  for (let i = 1; i <= 15; i++) {
    const id = `p:n${String(i).padStart(2, '0')}`;
    const handle = `new${String(i).padStart(2, '0')}`;
    await db.query(
      `insert into entities (id, type, name, meta) values ($1, 'person', $2, $3::jsonb)`,
      [id, `New ${i}`, JSON.stringify({ follow: true, x_handle: handle })],
    );
  }
  await db.query(
    `insert into entities (id, type, name, meta) values ('p:old', 'person', 'Old User', '{"follow": true, "x_handle": "olduser"}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('olduser', 'Old User', 'p:old', 'seed', '2026-12-11T10:00:00Z', '2026-12-04T12:00:00Z')`,
  );

  // Budget = 2: batch 1 fresh consumes 1 (completes, making those 15 eligible for backfill),
  // batch 2 fresh consumes 1 (hits cap). Both fresh batches must run before any backfill call.
  const calls: { handles: string[]; since: Date; until: Date | undefined }[] = [];
  const read: Reader = async (handles, since, _maxItems, until) => {
    calls.push({ handles, since, until });
    const h = handles[0];
    return {
      raw: [rawRow({ id: `f-${calls.length}`, handle: h, text: 'fresh post', createdAt: 'Fri Dec 11 11:30:00 +0000 2026' })],
      cost_usd: null,
    };
  };

  const res = await pollX(db, {
    read,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '3', FIBER_X_RUN_MAX: '5' },
  });

  assert.equal(res.capped, true);
  assert.equal(calls.length, 2);
  // Call 0: batch 1 fresh (15 new handles, last 7d, no until).
  assert.equal(calls[0].handles.length, 15);
  assert.deepEqual(calls[0].since, new Date('2026-12-04T12:00:00Z'));
  assert.equal(calls[0].until, undefined);
  // Call 1: batch 2 fresh (olduser from newest_at, no until) — NOT backfill for batch 1.
  assert.deepEqual(calls[1].handles, ['olduser']);
  assert.deepEqual(calls[1].since, new Date('2026-12-11T10:00:00Z'));
  assert.equal(calls[1].until, undefined);
}));

test('backfill walks backwards', () => withSchema('x_read_backfill_backwards', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  const calls: { since: Date; until: Date | undefined; backfilledBefore: Date | null }[] = [];
  const read: Reader = async (_handles, since, _maxItems, until) => {
    const backfilledBefore = (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0]?.backfilled_to ?? null;
    calls.push({ since, until, backfilledBefore });
    return { raw: [], cost_usd: null };
  };

  await pollX(db, { read, now: () => Date.parse('2026-12-11T00:00:00Z'), env: {} });

  // Call 0: fresh [now - 7d, now] (no until).
  assert.deepEqual(calls[0].since, new Date('2026-12-04T00:00:00Z'));
  assert.equal(calls[0].until, undefined);

  // Call 1: first backfill window [now - 14d, now - 7d].
  assert.deepEqual(calls[1].backfilledBefore, new Date('2026-12-04T00:00:00Z'));
  assert.deepEqual(calls[1].since, new Date('2026-11-27T00:00:00Z'));
  assert.deepEqual(calls[1].until, new Date('2026-12-04T00:00:00Z'));

  // Call 2: second backfill window starts at now - 14d -> [now - 21d, now - 14d].
  assert.deepEqual(calls[2].backfilledBefore, new Date('2026-11-27T00:00:00Z'));
  assert.deepEqual(calls[2].since, new Date('2026-11-20T00:00:00Z'));
  assert.deepEqual(calls[2].until, new Date('2026-11-27T00:00:00Z'));

  // 1 fresh window (7d) + 4 backfill windows (3*7d + 2d = 23d) = 5 total calls covering the 30d default horizon.
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.at(-1)!.since, new Date('2026-11-11T00:00:00Z'));
  assert.deepEqual(calls.at(-1)!.until, new Date('2026-11-13T00:00:00Z'));

  const finalRow = (await db.query(`select newest_at, backfilled_to from x_accounts where handle = 'ann'`)).rows[0];
  assert.deepEqual(finalRow.newest_at, new Date('2026-12-10T23:45:00Z'));
  assert.deepEqual(finalRow.backfilled_to, new Date('2026-11-11T00:00:00Z'));
}));

test('backfill stops at 30 days by default and honors FIBER_X_BACKFILL_DAYS', () => withSchema('x_read_backfill_30d_stop', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  // now = 2026-12-11T00:00:00Z -> default 30d horizon = 2026-11-11T00:00:00Z; backfilled_to = now - 28d = 2026-11-13T00:00:00Z.
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-10T23:45:00Z', '2026-11-13T00:00:00Z')`,
  );

  const calls: { since: Date; until: Date | undefined }[] = [];
  const read: Reader = async (_handles, since, _maxItems, until) => {
    calls.push({ since, until });
    return { raw: [], cost_usd: null };
  };

  const now = () => Date.parse('2026-12-11T00:00:00Z');
  await pollX(db, { read, now, env: {} });

  // Call 0: fresh [2026-12-10T23:45:00Z, undefined]; Call 1: one clamped backfill window [now - 30d, now - 28d].
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].since, new Date('2026-12-10T23:45:00Z'));
  assert.equal(calls[0].until, undefined);
  assert.deepEqual(calls[1].since, new Date('2026-11-11T00:00:00Z'));
  assert.deepEqual(calls[1].until, new Date('2026-11-13T00:00:00Z'));

  const afterFirst = (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0].backfilled_to;
  assert.deepEqual(afterFirst, new Date('2026-11-11T00:00:00Z'));

  // Subsequent poll at same now does fresh only, zero backfill calls.
  calls.length = 0;
  await pollX(db, { read, now, env: {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].until, undefined);

  // Overriding FIBER_X_BACKFILL_DAYS extends the horizon further back.
  calls.length = 0;
  await pollX(db, { read, now, env: { FIBER_X_BACKFILL_DAYS: '35' } });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].since, new Date('2026-11-06T00:00:00Z'));
  assert.deepEqual(calls[1].until, new Date('2026-11-11T00:00:00Z'));
  const afterExtended = (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0].backfilled_to;
  assert.deepEqual(afterExtended, new Date('2026-11-06T00:00:00Z'));
}));

test('backfill never moves newest_at', () => withSchema('x_read_backfill_newest_at', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialNewest = new Date('2026-12-11T11:50:00Z');
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', $1, '2026-11-13T12:00:00Z')`,
    [initialNewest],
  );

  // Fresh returns nothing (newest_at stays 11:50 because now - 15m = 11:45 < 11:50).
  // Backfill returns a historical post AND even a newer-timestamped post to prove backfill never touches newest_at.
  const read: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    return {
      raw: [
        rawRow({ id: 'bf-1', handle: 'ann', text: 'older post', createdAt: 'Thu Nov 12 12:00:00 +0000 2026' }),
        rawRow({ id: 'bf-2', handle: 'ann', text: 'skewed newer post', createdAt: 'Fri Dec 11 11:55:00 +0000 2026' }),
      ],
      cost_usd: null,
    };
  };

  await pollX(db, { read, now: () => Date.parse('2026-12-11T12:00:00Z'), env: {} });

  const row = (await db.query(`select newest_at, backfilled_to from x_accounts where handle = 'ann'`)).rows[0];
  assert.deepEqual(row.newest_at, initialNewest);
  assert.deepEqual(row.backfilled_to, new Date('2026-11-11T12:00:00Z'));
  assert.equal((await db.query(`select count(*)::int as n from items`)).rows[0].n, 2);
}));

test('a capped backfill window saves progress to the oldest post reached and resumes there next day', () => withSchema('x_read_backfill_partial', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb),
      ('p:bob', 'person', 'Bob Ray', '{"follow": true, "x_handle": "bob"}'::jsonb),
      ('p:carol', 'person', 'Carol Null', '{"follow": true, "x_handle": "carol"}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to) values
      ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T11:30:00Z', '2026-12-04T12:00:00Z'),
      ('bob', 'Bob Ray', 'p:bob', 'seed', '2026-12-11T11:30:00Z', '2026-11-20T12:00:00Z'),
      ('carol', 'Carol Null', 'p:carol', 'seed', '2026-12-11T11:30:00Z', null)`,
  );

  // Day 1: backfill share = 2, RUN_MAX = 2 -> single full page of 2 posts hits the backfill share.
  // backfilled_to for ann moves to oldest post reached (2026-12-02T10:00:00Z); bob keeps older floor (Nov 20); carol stays null.
  let day1BfCalls = 0;
  const day1Read: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    day1BfCalls++;
    return {
      raw: [
        rawRow({ id: 'bp-1', handle: 'ann', text: 'p1', createdAt: 'Thu Dec 03 12:00:00 +0000 2026' }),
        rawRow({ id: 'bp-2', handle: 'ann', text: 'p2', createdAt: 'Wed Dec 02 10:00:00 +0000 2026' }),
      ],
      cost_usd: null,
    };
  };
  await pollX(db, {
    read: day1Read,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '2000', FIBER_X_BACKFILL_DAILY_MAX: '2', FIBER_X_RUN_MAX: '2' },
  });
  assert.equal(day1BfCalls, 1);

  const floorsDay1 = Object.fromEntries(
    (await db.query(`select entity_id, backfilled_to from x_accounts`)).rows.map((r) => [r.entity_id, r.backfilled_to]),
  );
  assert.deepEqual(floorsDay1['p:ann'], new Date('2026-12-02T10:00:00Z'));
  assert.deepEqual(floorsDay1['p:bob'], new Date('2026-11-20T12:00:00Z'));
  assert.equal(floorsDay1['p:carol'], null);

  // Day 2 (next UTC day): backfill starts its until right at 2026-12-02T10:00:00Z.
  const day2BfUntils: (Date | undefined)[] = [];
  const day2Read: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    day2BfUntils.push(until);
    return {
      raw: [rawRow({ id: 'bp-3', handle: 'ann', text: 'p3', createdAt: 'Tue Dec 01 08:00:00 +0000 2026' })],
      cost_usd: null,
    };
  };
  await pollX(db, {
    read: day2Read,
    now: () => Date.parse('2026-12-12T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '2000', FIBER_X_BACKFILL_DAILY_MAX: '2', FIBER_X_RUN_MAX: '2' },
  });
  assert.deepEqual(day2BfUntils[0], new Date('2026-12-02T10:00:00Z'));
}));

test('errored and stalled backfill windows leave backfilled_to unchanged', () => withSchema('x_read_backfill_incomplete', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialFloor = new Date('2026-12-04T12:00:00Z');
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T11:30:00Z', $1)`,
    [initialFloor],
  );
  const now = () => Date.parse('2026-12-11T12:00:00Z');
  const getFloor = async () => (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0].backfilled_to;

  // (a) Reader throws during backfill (even after an earlier page succeeded) -> backfilled_to stays unchanged and x_runs.error is written.
  let errCalls = 0;
  const failReader: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    errCalls++;
    if (errCalls === 1) {
      return {
        raw: [
          rawRow({ id: 'be-1', handle: 'ann', text: 'p1', createdAt: 'Thu Dec 03 12:00:00 +0000 2026' }),
          rawRow({ id: 'be-2', handle: 'ann', text: 'p2', createdAt: 'Wed Dec 02 12:00:00 +0000 2026' }),
        ],
        cost_usd: null,
      };
    }
    throw new Error('backfill apify error');
  };
  await pollX(db, { read: failReader, now, env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' } });
  assert.equal(errCalls, 2);
  assert.deepEqual(await getFloor(), initialFloor);
  const errs = (await db.query(`select error from x_runs where error is not null`)).rows;
  assert.deepEqual(errs, [{ error: 'backfill apify error' }]);

  // (b) Non-decreasing oldest timestamp during backfill paging -> stops as stalled, backfilled_to unchanged.
  let stallCalls = 0;
  const stallReader: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    stallCalls++;
    return {
      raw: [
        rawRow({ id: `bs-${stallCalls}a`, handle: 'ann', text: 'a', createdAt: 'Thu Dec 03 12:00:00 +0000 2026' }),
        rawRow({ id: `bs-${stallCalls}b`, handle: 'ann', text: 'b', createdAt: 'Thu Dec 03 12:00:00 +0000 2026' }),
      ],
      cost_usd: null,
    };
  };
  await pollX(db, { read: stallReader, now, env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' } });
  assert.equal(stallCalls, 2);
  assert.deepEqual(await getFloor(), initialFloor);
}));

test('pre-existing cursors with null backfilled_to are skipped by backfill', () => withSchema('x_read_legacy_cursor', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`);

  const calls: { since: Date; until: Date | undefined }[] = [];
  const read: Reader = async (_handles, since, _maxItems, until) => {
    calls.push({ since, until });
    return { raw: [], cost_usd: null };
  };

  await pollX(db, { read, now: () => Date.parse('2026-12-11T12:00:00Z'), env: {} });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].since, new Date('2026-12-11T00:00:00Z'));
  assert.equal(calls[0].until, undefined);
  const row = (await db.query(`select newest_at, backfilled_to from x_accounts where handle = 'ann'`)).rows[0];
  assert.deepEqual(row.newest_at, new Date('2026-12-11T11:45:00Z'));
  assert.equal(row.backfilled_to, null);
}));

test('backfill batches by backfilled_to descending and uses the largest floor in a mixed batch', () => withSchema('x_read_backfill_batching', async (db) => {
  await seedXSource(db);
  // Seed 2 people with different floors (7d ago vs 21d ago) in one batch.
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:ann', 'person', 'Ann', '{"follow": true, "x_handle": "ann"}'::jsonb),
      ('p:bob', 'person', 'Bob', '{"follow": true, "x_handle": "bob"}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to) values
      ('ann', 'Ann', 'p:ann', 'seed', '2026-12-11T11:00:00Z', '2026-12-04T12:00:00Z'),
      ('bob', 'Bob', 'p:bob', 'seed', '2026-12-11T11:00:00Z', '2026-11-20T12:00:00Z')`,
  );

  const bfCalls: { handles: string[]; since: Date; until: Date | undefined; floors: Record<string, Date | null> }[] = [];
  const read: Reader = async (handles, since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    const rows = (await db.query(`select entity_id, backfilled_to from x_accounts`)).rows;
    const floors = Object.fromEntries(rows.map((r) => [r.entity_id, r.backfilled_to]));
    bfCalls.push({ handles, since, until, floors });
    return { raw: [], cost_usd: null };
  };

  await pollX(db, { read, now: () => Date.parse('2026-12-11T12:00:00Z'), env: {} });

  // Ordered by backfilled_to descending: ann (Dec 4) before bob (Nov 20).
  assert.deepEqual(bfCalls[0].handles, ['ann', 'bob']);
  // Window 1 uses largest floor (Dec 4) -> [Nov 27, Dec 4].
  assert.deepEqual(bfCalls[0].since, new Date('2026-11-27T12:00:00Z'));
  assert.deepEqual(bfCalls[0].until, new Date('2026-12-04T12:00:00Z'));
  // After window 1: ann moves to Nov 27, bob stays at Nov 20 (min(existing, windowStart), never moves forward).
  assert.deepEqual(bfCalls[1].floors['p:ann'], new Date('2026-11-27T12:00:00Z'));
  assert.deepEqual(bfCalls[1].floors['p:bob'], new Date('2026-11-20T12:00:00Z'));
  // Window 2: [Nov 20, Nov 27]; Window 3: [Nov 13, Nov 20] moves both to Nov 13.
  assert.deepEqual(bfCalls[2].since, new Date('2026-11-13T12:00:00Z'));
  assert.deepEqual(bfCalls[2].until, new Date('2026-11-20T12:00:00Z'));
  assert.deepEqual(bfCalls[3].floors['p:ann'], new Date('2026-11-13T12:00:00Z'));
  assert.deepEqual(bfCalls[3].floors['p:bob'], new Date('2026-11-13T12:00:00Z'));
}));

test('backfill splits >15 people into batches sorted by backfilled_to descending', () => withSchema('x_read_backfill_16', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');
  const dayMs = 86_400_000;
  for (let i = 1; i <= 16; i++) {
    const id = `p:b${String(i).padStart(2, '0')}`;
    const handle = `bf${String(i).padStart(2, '0')}`;
    await db.query(
      `insert into entities (id, type, name, meta) values ($1, 'person', $2, $3::jsonb)`,
      [id, `BF ${i}`, JSON.stringify({ follow: true, x_handle: handle })],
    );
    // Give b01 the oldest floor (now - 29d) and b16 the newest floor (now - 14d) so descending order reverses id order.
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to) values ($1, $2, $3, 'seed', $4, $5)`,
      [handle, `BF ${i}`, id, new Date(nowMs - 3_600_000), new Date(nowMs - (30 - i) * dayMs)],
    );
  }

  const bfBatches: string[][] = [];
  const read: Reader = async (handles, since, _maxItems, until) => {
    if (until) {
      assert.ok(handles.length <= 15);
      assert.ok(buildQuery(handles, since, until).length <= 500);
      if (bfBatches.length === 0 || bfBatches.at(-1)!.join(',') !== handles.join(',')) {
        bfBatches.push(handles);
      }
    }
    return { raw: [], cost_usd: null };
  };

  await pollX(db, { read, now: () => nowMs, env: {} });
  assert.equal(bfBatches.length, 2);
  assert.equal(bfBatches[0].length, 15);
  assert.equal(bfBatches[0][0], 'bf16');
  assert.equal(bfBatches[0][14], 'bf02');
  assert.deepEqual(bfBatches[1], ['bf01']);
}));

test('daily cap across multiple UTC days keeps advancing backfill backwards without restarting', () => withSchema('x_read_multiday', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  // One post in the newest week and one in each of the four preceding 7-day backfill windows.
  const timeline = [
    { id: 'd0', at: new Date('2026-12-07T12:00:00Z') }, // fresh [Dec 4, Dec 11]
    { id: 'd1', at: new Date('2026-12-01T12:00:00Z') }, // backfill [Nov 27, Dec 4]
    { id: 'd2', at: new Date('2026-11-24T12:00:00Z') }, // backfill [Nov 20, Nov 27]
    { id: 'd3', at: new Date('2026-11-17T12:00:00Z') }, // backfill [Nov 13, Nov 20]
    { id: 'd4', at: new Date('2026-11-10T12:00:00Z') }, // backfill [Nov 6, Nov 13]
  ];

  const makeReader = (log: { since: Date; until: Date | undefined }[]): Reader => async (_handles, since, maxItems, until) => {
    log.push({ since, until });
    const rows = timeline
      .filter((p) => p.at.getTime() >= since.getTime() && (!until || p.at.getTime() < until.getTime()))
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, maxItems)
      .map((p) => rawRow({ id: p.id, handle: 'ann', text: `post ${p.id}`, createdAt: p.at.toUTCString() }));
    return { raw: rows, cost_usd: null };
  };

  const getCursorRow = async () => (await db.query(`select newest_at, backfilled_to from x_accounts where handle = 'ann'`)).rows[0] ?? null;

  // Day 1: dailyMax = 303 leaves 3 - usedFresh = 2 for backfill after fresh [Dec 4, Dec 11] (1 item -> backfilled_to = Dec 4):
  // backfill [Nov 27, Dec 4] (1 item -> backfilled_to = Nov 27);
  // backfill [Nov 20, Nov 27] asks for n=1 and gets 1 item (d2 at Nov 24) -> capped, saves partial progress to Nov 24.
  const day1Calls: { since: Date; until: Date | undefined }[] = [];
  const day1 = await pollX(db, {
    read: makeReader(day1Calls),
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '433', FIBER_X_RUN_MAX: '5', FIBER_X_WINDOW_DAYS: '7', FIBER_X_BACKFILL_DAYS: '45' },
  });
  assert.equal(day1.capped, false);
  assert.equal(day1.stored, 3);
  const afterDay1 = await getCursorRow();
  assert.deepEqual(afterDay1.newest_at, new Date('2026-12-11T11:45:00Z'));
  assert.deepEqual(afterDay1.backfilled_to, new Date('2026-11-24T12:00:00Z'));

  // Day 2 (next UTC day): cap resets; fresh runs first [Dec 11 11:45, undefined] (0 items -> moves newest_at),
  // then backfill resumes right at Nov 24 going backwards to the 45d horizon (storing d3 and d4).
  const day2Calls: { since: Date; until: Date | undefined }[] = [];
  const day2 = await pollX(db, {
    read: makeReader(day2Calls),
    now: () => Date.parse('2026-12-12T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '433', FIBER_X_RUN_MAX: '5', FIBER_X_WINDOW_DAYS: '7', FIBER_X_BACKFILL_DAYS: '45' },
  });
  assert.equal(day2.capped, false);
  assert.deepEqual(day2Calls[0].since, new Date('2026-12-11T11:45:00Z'));
  assert.equal(day2Calls[0].until, undefined);
  assert.deepEqual(day2Calls[1].since, new Date('2026-11-17T12:00:00Z'));
  assert.deepEqual(day2Calls[1].until, new Date('2026-11-24T12:00:00Z'));
  const afterDay2 = await getCursorRow();
  assert.deepEqual(afterDay2.newest_at, new Date('2026-12-12T11:45:00Z'));
  assert.deepEqual(afterDay2.backfilled_to, new Date('2026-10-28T12:00:00Z'));
  assert.ok(afterDay2.backfilled_to.getTime() < afterDay1.backfilled_to.getTime());
  // d0..d4 are each stored once.
  assert.equal((await db.query(`select count(*)::int as n from items`)).rows[0].n, 5);
}));

test('the cursor moves only forward and only after storing', () => withSchema('x_read_cursor', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  const tNow = Date.parse('2026-12-11T12:00:00Z');
  const getCursor = async () => (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0]?.newest_at ?? null;

  // (i) A run that throws leaves the cursor unchanged (still absent) and logs x_runs.error.
  const failingRead: Reader = async () => { throw new Error('apify down'); };
  await pollX(db, { read: failingRead, now: () => tNow, env: {} });
  assert.equal(await getCursor(), null);
  const errRuns = (await db.query(`select error from x_runs`)).rows;
  assert.deepEqual(errRuns, [{ error: 'apify down' }]);

  // (ii) A complete empty read walks forward and ends at now - 15m.
  const emptyRead: Reader = async () => ({ raw: [], cost_usd: null });
  await pollX(db, { read: emptyRead, now: () => tNow, env: {} });
  assert.deepEqual(await getCursor(), new Date('2026-12-11T11:45:00Z'));

  // (i) Again with an existing cursor: a run that throws leaves the existing cursor unchanged.
  await pollX(db, { read: failingRead, now: () => tNow + 600_000, env: {} });
  assert.deepEqual(await getCursor(), new Date('2026-12-11T11:45:00Z'));

  // (iii) A complete read with a post at T > now - 15m sets the cursor to T.
  const postTime = new Date('2026-12-11T11:55:00Z');
  const postRead: Reader = async () => ({
    raw: [rawRow({ id: '301', handle: 'ann', text: 'hello', createdAt: postTime.toUTCString() })],
    cost_usd: null,
  });
  await pollX(db, { read: postRead, now: () => tNow, env: {} });
  assert.deepEqual(await getCursor(), postTime);

  // (iv) An existing cursor later than all candidate values (now - 15m and post time) never moves back.
  const futureCursor = new Date('2026-12-11T15:00:00Z');
  await db.query(`update x_accounts set newest_at = $1 where handle = 'ann'`, [futureCursor]);
  await pollX(db, { read: postRead, now: () => tNow, env: {} });
  assert.deepEqual(await getCursor(), futureCursor);
}));

test('an overlapping run stores a post once even if handle casing changes', () => withSchema('x_read_overlap', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`);

  const now = () => Date.parse('2026-12-11T12:00:00Z');
  const r1 = await pollX(db, {
    read: async () => ({ raw: [rawRow({ id: '401', handle: 'Ann', text: 'same post twice', createdAt: 'Fri Dec 11 11:30:00 +0000 2026' })], cost_usd: null }),
    now,
    env: {},
  });
  const r2 = await pollX(db, {
    read: async () => ({ raw: [rawRow({ id: '401', handle: 'ann', text: 'same post twice', createdAt: 'Fri Dec 11 11:30:00 +0000 2026' })], cost_usd: null }),
    now,
    env: {},
  });
  assert.equal(r1.stored, 1);
  assert.equal(r2.stored, 0);
  assert.equal((await db.query(`select count(*)::int as n from items`)).rows[0].n, 1);
}));

test('the daily cap stops the reader', () => withSchema('x_read_cap', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error)
     values ($1, 'test-actor', $2, $1, 1, null, null)`,
    [new Date(nowMs - 60_000), ['ann']],
  );

  let called = 0;
  const read: Reader = async () => { called++; return { raw: [], cost_usd: null }; };

  const res = await pollX(db, { read, now: () => nowMs, env: { FIBER_X_DAILY_MAX: '1' } });
  assert.equal(called, 0);
  assert.deepEqual(res, { runs: 0, stored: 0, dropped: 0, capped: true });
  const src = (await db.query(`select poll_error from sources where id = 'x'`)).rows[0];
  assert.equal(src.poll_error, 'daily cap reached');
}));

test('the monthly cap stops the reader, sets poll_error, and clears it on the next successful run', () => withSchema('x_read_monthly_cap', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`);
  // Previous month's spend does not count toward December; earlier December runs sum to 10.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
      ('2026-11-30T23:59:00Z', 'test-actor', array['ann'], '2026-11-30T00:00:00Z', 100, null, null, 'fresh'),
      ('2026-12-01T00:00:00Z', 'test-actor', array['ann'], '2026-12-01T00:00:00Z', 6, null, null, 'fresh'),
      ('2026-12-10T12:00:00Z', 'test-actor', array['ann'], '2026-12-10T00:00:00Z', 4, null, null, 'backfill')`,
  );

  let called = 0;
  const read: Reader = async () => { called++; return { raw: [], cost_usd: null }; };

  const decNow = () => Date.parse('2026-12-11T12:00:00Z');
  const capped = await pollX(db, { read, now: decNow, env: { FIBER_X_DAILY_MAX: '2000', FIBER_X_MONTHLY_MAX: '10' } });
  assert.equal(called, 0);
  assert.deepEqual(capped, { runs: 0, stored: 0, dropped: 0, capped: true });
  assert.equal((await db.query(`select poll_error from sources where id = 'x'`)).rows[0].poll_error, 'monthly cap reached');

  // Next month resets monthly spend; a successful run clears poll_error.
  const janNow = () => Date.parse('2027-01-01T00:05:00Z');
  const ok = await pollX(db, { read, now: janNow, env: { FIBER_X_DAILY_MAX: '2000', FIBER_X_MONTHLY_MAX: '10' } });
  assert.equal(ok.capped, false);
  assert.ok(called >= 1);
  assert.equal((await db.query(`select poll_error from sources where id = 'x'`)).rows[0].poll_error, null);

  // Hitting monthly cap mid-paging stops cleanly, leaves cursor unchanged, and sets poll_error.
  const cursorBefore = (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at;
  const maxItemsSeen: number[] = [];
  let seq = 0;
  const pagingRead: Reader = async (_handles, _since, maxItems) => {
    maxItemsSeen.push(maxItems);
    const rows = Array.from({ length: maxItems }, (_, i) => {
      seq++;
      return rawRow({
        id: `mc-${seq}`,
        handle: 'ann',
        text: `post ${seq}`,
        createdAt: new Date(Date.parse('2027-01-01T11:50:00Z') - seq * 60_000).toUTCString(),
      });
    });
    return { raw: rows, cost_usd: null };
  };
  const midCap = await pollX(db, {
    read: pagingRead,
    now: () => Date.parse('2027-01-01T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '4', FIBER_X_DAILY_MAX: '2000', FIBER_X_MONTHLY_MAX: '6' },
  });
  assert.equal(midCap.capped, true);
  assert.deepEqual(maxItemsSeen, [4, 2]);
  assert.deepEqual((await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at, cursorBefore);
  assert.equal((await db.query(`select poll_error from sources where id = 'x'`)).rows[0].poll_error, 'monthly cap reached');
}));

test('backfill daily share enforces FIBER_X_BACKFILL_DAILY_MAX and holds back 300 items for fresh polls', () => withSchema('x_read_backfill_share', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T10:00:00Z', '2026-12-04T12:00:00Z')`,
  );

  // Case 1: dailyMax=350, backfillDailyMax=1000. Fresh uses 20 items -> backfill gets min(1000, 350 - 20 - 300) = 30.
  let freshReturned = false;
  let seq = 0;
  const bfMaxItems: number[] = [];
  const reserveRead: Reader = async (_handles, since, maxItems, until) => {
    if (!until) {
      if (freshReturned) return { raw: [], cost_usd: null };
      freshReturned = true;
      return {
        raw: Array.from({ length: 20 }, (_, i) => rawRow({
          id: `fr-${i}`,
          handle: 'ann',
          text: `fresh ${i}`,
          createdAt: new Date(Date.parse('2026-12-11T11:30:00Z') - i * 1000).toUTCString(),
        })),
        cost_usd: null,
      };
    }
    bfMaxItems.push(maxItems);
    return {
      raw: Array.from({ length: maxItems }, (_, i) => {
        seq++;
        return rawRow({
          id: `bf-${seq}`,
          handle: 'ann',
          text: `bf ${seq}`,
          createdAt: new Date(until.getTime() - (seq * 60_000 + i * 1000)).toUTCString(),
        });
      }),
      cost_usd: null,
    };
  };

  const t1 = Date.parse('2026-12-11T12:00:00Z');
  const r1 = await pollX(db, {
    read: reserveRead,
    now: () => t1,
    env: { FIBER_X_DAILY_MAX: '500', FIBER_X_BACKFILL_DAILY_MAX: '1000', FIBER_X_RUN_MAX: '25' },
  });
  assert.equal(r1.capped, false);
  assert.deepEqual(bfMaxItems, [25, 5]);
  assert.equal((await db.query(`select poll_error from sources where id = 'x'`)).rows[0].poll_error, null);
  const runSummary = (await db.query(`select pass, sum(items)::int as items from x_runs group by pass order by pass`)).rows;
  assert.deepEqual(runSummary, [
    { pass: 'backfill', items: 30 },
    { pass: 'fresh', items: 20 },
  ]);

  // Later fresh poll the same UTC day can use the held-back 300 items; backfill makes 0 calls.
  let poll2Fresh = 0;
  let poll2Bf = 0;
  const r2 = await pollX(db, {
    read: async (_handles, _since, maxItems, until) => {
      if (!until) {
        poll2Fresh++;
        return {
          raw: Array.from({ length: Math.min(maxItems, 10) }, (_, i) => rawRow({
            id: `fr2-${i}`,
            handle: 'ann',
            text: `fresh2 ${i}`,
            createdAt: new Date(Date.parse('2026-12-11T12:50:00Z') - i * 1000).toUTCString(),
          })),
          cost_usd: null,
        };
      }
      poll2Bf++;
      return { raw: [], cost_usd: null };
    },
    now: () => Date.parse('2026-12-11T13:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '500', FIBER_X_BACKFILL_DAILY_MAX: '1000', FIBER_X_RUN_MAX: '25' },
  });
  assert.equal(r2.capped, false);
  assert.equal(poll2Fresh, 1);
  assert.equal(poll2Bf, 0);

  // Case 2: next UTC day, FIBER_X_BACKFILL_DAILY_MAX=15 caps backfill across two polls even with huge dailyMax.
  const day2BfMax: number[] = [];
  let seq2 = 0;
  const capBfRead: Reader = async (_handles, _since, maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    day2BfMax.push(maxItems);
    return {
      raw: Array.from({ length: maxItems }, () => {
        seq2++;
        return rawRow({
          id: `bf2-${seq2}`,
          handle: 'ann',
          text: `bf2 ${seq2}`,
          createdAt: new Date(until.getTime() - seq2 * 60_000).toUTCString(),
        });
      }),
      cost_usd: null,
    };
  };
  await pollX(db, {
    read: capBfRead,
    now: () => Date.parse('2026-12-12T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '2000', FIBER_X_BACKFILL_DAILY_MAX: '15', FIBER_X_RUN_MAX: '10' },
  });
  assert.deepEqual(day2BfMax, [10, 5]);

  // Second poll same UTC day: fresh runs, backfill spends 0 because backfillUsedToday == 15.
  let day2Poll2Fresh = 0;
  let day2Poll2Bf = 0;
  await pollX(db, {
    read: async (_handles, _since, _maxItems, until) => {
      if (!until) day2Poll2Fresh++;
      else day2Poll2Bf++;
      return { raw: [], cost_usd: null };
    },
    now: () => Date.parse('2026-12-12T13:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '2000', FIBER_X_BACKFILL_DAILY_MAX: '15', FIBER_X_RUN_MAX: '10' },
  });
  assert.equal(day2Poll2Fresh, 1);
  assert.equal(day2Poll2Bf, 0);
}));

test('a timed-out or aborted run records items = n and counts n toward usedToday, while other errors record 0', () => withSchema('x_read_timeout_spend', async (db) => {
  await seedXSource(db);
  // 16 people -> 2 fresh batches of 15 and 1.
  for (let i = 1; i <= 16; i++) {
    const id = `p:t${String(i).padStart(2, '0')}`;
    const handle = `to${String(i).padStart(2, '0')}`;
    await db.query(
      `insert into entities (id, type, name, meta) values ($1, 'person', $2, $3::jsonb)`,
      [id, `TO ${i}`, JSON.stringify({ follow: true, x_handle: handle })],
    );
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, newest_at) values ($1, $2, $3, 'seed', '2026-12-11T00:00:00Z')`,
      [handle, `TO ${i}`, id],
    );
  }

  const now = () => Date.parse('2026-12-11T12:00:00Z');

  // Batch 1 throws a regular HTTP error -> items = 0, usedToday stays 0, batch 2 still runs and throws AbortError -> items = 10, usedToday = 10.
  let calls = 0;
  await pollX(db, {
    read: async () => {
      calls++;
      if (calls === 1) throw new Error('Apify HTTP 502: bad gateway');
      throw new DOMException('The operation was aborted', 'AbortError');
    },
    now,
    env: { FIBER_X_RUN_MAX: '10', FIBER_X_DAILY_MAX: '15' },
  });
  assert.equal(calls, 2);
  const runs1 = (await db.query(`select items, error, pass from x_runs order by id`)).rows;
  assert.deepEqual(runs1, [
    { items: 0, error: 'Apify HTTP 502: bad gateway', pass: 'fresh' },
    { items: 10, error: 'The operation was aborted', pass: 'fresh' },
  ]);

  // Next poll the same UTC day sees usedToday == 10 == dailyMax and makes 0 calls.
  let sameDayCalls = 0;
  const capped = await pollX(db, {
    read: async () => { sameDayCalls++; return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-11T13:00:00Z'),
    env: { FIBER_X_RUN_MAX: '10', FIBER_X_DAILY_MAX: '15' },
  });
  assert.equal(sameDayCalls, 0);
  assert.equal(capped.capped, true);

  // Next UTC day: TimeoutError on batch 1 charges n=10 into usedToday so batch 2 is skipped within the same pollX!
  let day2Calls = 0;
  const day2 = await pollX(db, {
    read: async () => {
      day2Calls++;
      throw new DOMException('The operation timed out', 'TimeoutError');
    },
    now: () => Date.parse('2026-12-12T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '10', FIBER_X_DAILY_MAX: '15' },
  });
  assert.equal(day2Calls, 1);
  assert.equal(day2.capped, true);
  const day2Runs = (await db.query(`select items, error from x_runs where started_at >= '2026-12-12T00:00:00Z'`)).rows;
  assert.deepEqual(day2Runs, [{ items: 10, error: 'The operation timed out' }]);
}));

test('FIBER_X_RUN_MAX supports paid limits up to 500 and clamps above 500', () => withSchema('x_read_run_max_clamp', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`);

  const maxItemsSeen: number[] = [];
  const untilsSeen: (Date | undefined)[] = [];
  const read: Reader = async (_handles, _since, maxItems, until) => {
    maxItemsSeen.push(maxItems);
    untilsSeen.push(until);
    if (maxItemsSeen.length === 1) {
      return {
        raw: Array.from({ length: 200 }, (_, i) => rawRow({
          id: `c1-${i}`,
          handle: 'ann',
          text: `post ${i}`,
          createdAt: new Date(Date.parse('2026-12-11T11:50:00Z') - i * 30_000).toUTCString(),
        })),
        cost_usd: null,
      };
    }
    return {
      raw: [rawRow({ id: 'c2-0', handle: 'ann', text: 'older post', createdAt: 'Fri Dec 11 10:00:00 +0000 2026' })],
      cost_usd: null,
    };
  };

  const res = await pollX(db, {
    read,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '200', FIBER_X_DAILY_MAX: '1000' },
  });

  assert.deepEqual(maxItemsSeen, [200, 200]);
  assert.equal(untilsSeen[0], undefined);
  assert.ok(untilsSeen[1] instanceof Date);
  assert.deepEqual(res, { runs: 2, stored: 201, dropped: 0, capped: false });
}));

test('pollX tier vip reads only seed and owner active accounts and skips backfill', () => withSchema('x_read_tier_vip', async (db) => {
  await seedXSource(db);
  await db.query(`
    insert into entities (id, type, name, meta) values
      ('p:vip', 'person', 'VIP Seed', '{"follow": true, "x_handle": "vipseed"}'::jsonb);
    insert into x_accounts (handle, name, entity_id, origin, status, newest_at, backfilled_to) values
      ('vipseed', 'VIP Seed', 'p:vip', 'seed', 'active', '2026-12-11T11:00:00Z', '2026-12-10T00:00:00Z'),
      ('vipowner', 'VIP Owner', null, 'owner', 'active', '2026-12-11T11:00:00Z', null),
      ('autocrowd', 'Auto Crowd', null, 'auto', 'active', '2026-12-11T11:00:00Z', null);
  `);

  const seenBatches: string[][] = [];
  const read: Reader = async (handles) => {
    seenBatches.push([...handles].sort());
    return { raw: [], cost_usd: null };
  };

  const res = await pollX(db, {
    read,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    tier: 'vip',
  });

  assert.equal(res.runs, 1);
  assert.deepEqual(seenBatches, [['vipowner', 'vipseed']]);
}));

test('paging fetches older windows until fewer than FIBER_X_RUN_MAX rows return', () => withSchema('x_read_paging', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`);

  const pages = [
    [
      rawRow({ id: '505', handle: 'ann', text: 'p5', createdAt: 'Fri Dec 11 11:50:00 +0000 2026' }),
      rawRow({ id: '504', handle: 'ann', text: 'p4', createdAt: 'Fri Dec 11 11:40:00 +0000 2026' }),
    ],
    [
      rawRow({ id: '503', handle: 'ann', text: 'p3', createdAt: 'Fri Dec 11 11:30:00 +0000 2026' }),
      rawRow({ id: '502', handle: 'ann', text: 'p2', createdAt: 'Fri Dec 11 11:20:00 +0000 2026' }),
    ],
    [
      rawRow({ id: '501', handle: 'ann', text: 'p1', createdAt: 'Fri Dec 11 11:10:00 +0000 2026' }),
    ],
  ];

  const calls: { maxItems: number; until: Date | undefined }[] = [];
  const read: Reader = async (_handles, _since, maxItems, until) => {
    const idx = calls.length;
    calls.push({ maxItems, until });
    return { raw: pages[idx] ?? [], cost_usd: null };
  };

  const res = await pollX(db, {
    read,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '100' },
  });

  assert.deepEqual(res, { runs: 3, stored: 5, dropped: 0, capped: false });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].until, undefined);
  assert.deepEqual(calls[1].until, new Date('2026-12-11T11:40:01Z'));
  assert.deepEqual(calls[2].until, new Date('2026-12-11T11:20:01Z'));
  assert.ok(calls[2].until!.getTime() < calls[1].until!.getTime());
  assert.equal((await db.query(`select count(*)::int as n from items`)).rows[0].n, 5);
  assert.equal((await db.query(`select count(*)::int as n from x_runs`)).rows[0].n, 3);
  const cursor = (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at;
  assert.deepEqual(cursor, new Date('2026-12-11T11:50:00Z'));
}));

test('incomplete paging leaves cursor unchanged when daily cap runs out mid-paging', () => withSchema('x_read_incomplete', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialCursor = new Date('2026-12-10T00:00:00Z');
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', $1)`, [initialCursor]);

  const pages = [
    [
      rawRow({ id: '603', handle: 'ann', text: 'p3', createdAt: 'Fri Dec 11 11:50:00 +0000 2026' }),
      rawRow({ id: '602', handle: 'ann', text: 'p2', createdAt: 'Fri Dec 11 11:40:00 +0000 2026' }),
    ],
    [
      rawRow({ id: '601', handle: 'ann', text: 'p1', createdAt: 'Fri Dec 11 11:30:00 +0000 2026' }),
    ],
  ];
  let idx = 0;
  const read: Reader = async () => ({ raw: pages[idx++] ?? [], cost_usd: null });

  // Page 1 takes 2 (left=1), Page 2 requests n=1 and returns 1 (raw.length >= n, left=0) -> incomplete!
  const res = await pollX(db, {
    read,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '5' },
  });

  assert.equal(res.capped, true);
  assert.equal(res.runs, 2);
  assert.equal(res.stored, 3);
  const cursor = (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at;
  assert.deepEqual(cursor, initialCursor);
  assert.equal((await db.query(`select poll_error from sources where id = 'x'`)).rows[0].poll_error, 'daily cap reached');
}));

test('non-decreasing oldest timestamp stops paging as incomplete and leaves cursor unchanged', () => withSchema('x_read_stall', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialCursor = new Date('2026-12-10T00:00:00Z');
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', $1)`, [initialCursor]);

  let calls = 0;
  const read: Reader = async () => {
    calls++;
    return {
      raw: [
        rawRow({ id: `70${calls}a`, handle: 'ann', text: 'a', createdAt: 'Fri Dec 11 11:40:00 +0000 2026' }),
        rawRow({ id: `70${calls}b`, handle: 'ann', text: 'b', createdAt: 'Fri Dec 11 11:40:00 +0000 2026' }),
      ],
      cost_usd: null,
    };
  };

  const res = await pollX(db, {
    read,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '20' },
  });

  assert.equal(calls, 2);
  assert.equal(res.capped, false);
  const cursor = (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at;
  assert.deepEqual(cursor, initialCursor);
}));

test('a stalled backfill window is skipped for the rest of the UTC day and retried the next UTC day', () => withSchema('x_read_backfill_stall_skip', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialFloor = new Date('2026-12-04T12:00:00Z');
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T11:30:00Z', $1)`,
    [initialFloor],
  );

  // Poll 1 (same UTC day): fresh returns empty; backfill stalls on page 2 with identical oldest timestamp.
  let bfCalls = 0;
  const stallingRead: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    bfCalls++;
    return {
      raw: [
        rawRow({ id: `s-${bfCalls}a`, handle: 'ann', text: 'a', createdAt: 'Thu Dec 03 12:00:00 +0000 2026' }),
        rawRow({ id: `s-${bfCalls}b`, handle: 'ann', text: 'b', createdAt: 'Thu Dec 03 12:00:00 +0000 2026' }),
      ],
      cost_usd: null,
    };
  };

  const day1t1 = Date.parse('2026-12-11T12:00:00Z');
  await pollX(db, { read: stallingRead, now: () => day1t1, env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' } });
  assert.equal(bfCalls, 2);
  const stalledRows = (await db.query(`select pass, error, handles, since from x_runs where error = 'stalled' and pass = 'backfill'`)).rows;
  assert.equal(stalledRows.length, 1);
  assert.equal(stalledRows[0].pass, 'backfill');
  assert.deepEqual(stalledRows[0].handles, ['ann']);
  assert.deepEqual(stalledRows[0].since, new Date('2026-11-27T12:00:00Z'));

  // Poll 2 (15 min later, same UTC day): fresh runs, stalled backfill window is skipped and logged once.
  const logs: string[] = [];
  const prevLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  let day1SecondBfCalls = 0;
  const sameDayRead: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    day1SecondBfCalls++;
    return { raw: [], cost_usd: null };
  };
  try {
    await pollX(db, {
      read: sameDayRead,
      now: () => Date.parse('2026-12-11T12:15:00Z'),
      env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' },
    });
  } finally {
    console.log = prevLog;
  }
  assert.equal(day1SecondBfCalls, 0);
  assert.equal(logs.filter((l) => l.includes('stalled')).length, 1);
  const floorAfterSameDay = (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0].backfilled_to;
  assert.deepEqual(floorAfterSameDay, initialFloor);

  // Poll 3 (next UTC day): backfill window is read again and completes.
  let day2BfCalls = 0;
  const nextDayRead: Reader = async (_handles, _since, _maxItems, until) => {
    if (!until) return { raw: [], cost_usd: null };
    day2BfCalls++;
    return { raw: [], cost_usd: null };
  };
  await pollX(db, {
    read: nextDayRead,
    now: () => Date.parse('2026-12-12T00:05:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' },
  });
  assert.ok(day2BfCalls >= 1, `expected backfill to run on next UTC day, got ${day2BfCalls}`);
  const floorAfterNextDay = (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0].backfilled_to;
  assert.deepEqual(floorAfterNextDay, new Date('2026-11-12T00:05:00Z'));
}));

test('a stalled fresh window is skipped for the rest of the UTC day and retried the next UTC day', () => withSchema('x_read_fresh_stall_skip', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialCursor = new Date('2026-12-10T00:00:00Z');
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', $1)`, [initialCursor]);

  // Poll 1: full page with no parseable rows stalls immediately and records error = 'stalled'.
  let poll1Calls = 0;
  const unparseableRead: Reader = async () => {
    poll1Calls++;
    return { raw: [{ bad: 1 }, { bad: 2 }], cost_usd: null };
  };
  await pollX(db, {
    read: unparseableRead,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '50' },
  });
  assert.equal(poll1Calls, 1);
  assert.equal((await db.query(`select count(*)::int as n from x_runs where error = 'stalled' and pass = 'fresh'`)).rows[0].n, 1);

  // Poll 2 (same UTC day): skipped with zero reader calls, logged once, cursor unchanged.
  const logs: string[] = [];
  const prevLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  let poll2Calls = 0;
  try {
    await pollX(db, {
      read: async () => { poll2Calls++; return { raw: [], cost_usd: null }; },
      now: () => Date.parse('2026-12-11T12:15:00Z'),
      env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '50' },
    });
  } finally {
    console.log = prevLog;
  }
  assert.equal(poll2Calls, 0);
  assert.equal(logs.filter((l) => l.includes('stalled')).length, 1);
  const cursorSameDay = (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at;
  assert.deepEqual(cursorSameDay, initialCursor);

  // Poll 3 (next UTC day): retried and advances cursor.
  let poll3Calls = 0;
  await pollX(db, {
    read: async () => { poll3Calls++; return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-12T00:05:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '50' },
  });
  assert.equal(poll3Calls, 1);
  const cursorNextDay = (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at;
  assert.deepEqual(cursorNextDay, new Date('2026-12-11T23:50:00Z'));
}));

test('a thrown run stays retryable on the next pollX the same day', () => withSchema('x_read_throw_retry', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z', '2026-11-13T12:00:00Z')`,
  );

  // Poll 1: both fresh and backfill throw.
  let poll1Calls = 0;
  await pollX(db, {
    read: async () => { poll1Calls++; throw new Error('Apify HTTP 502: bad gateway'); },
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: {},
  });
  assert.equal(poll1Calls, 2);
  const errors = (await db.query(`select error from x_runs order by id`)).rows.map((r) => r.error);
  assert.deepEqual(errors, ['Apify HTTP 502: bad gateway', 'Apify HTTP 502: bad gateway']);

  // Poll 2 (15 min later, same UTC day): both fresh and backfill are retried and complete.
  let poll2Calls = 0;
  await pollX(db, {
    read: async () => { poll2Calls++; return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-11T12:15:00Z'),
    env: {},
  });
  assert.equal(poll2Calls, 2);
  const row = (await db.query(`select newest_at, backfilled_to from x_accounts where handle = 'ann'`)).rows[0];
  assert.deepEqual(row.newest_at, new Date('2026-12-11T12:00:00Z'));
  assert.deepEqual(row.backfilled_to, new Date('2026-11-11T12:15:00Z'));
}));

test('a cursor-less batch whose first fresh read stalls is skipped later the same UTC day', () => withSchema('x_read_new_stall_skip', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  // Poll 1: cursor-less person's first fresh read (since = now - 7d) stalls.
  let poll1Calls = 0;
  await pollX(db, {
    read: async () => {
      poll1Calls++;
      return {
        raw: [
          rawRow({ id: `ns-${poll1Calls}a`, handle: 'ann', text: 'a', createdAt: 'Thu Dec 10 12:00:00 +0000 2026' }),
          rawRow({ id: `ns-${poll1Calls}b`, handle: 'ann', text: 'b', createdAt: 'Thu Dec 10 12:00:00 +0000 2026' }),
        ],
        cost_usd: null,
      };
    },
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '50' },
  });
  assert.equal(poll1Calls, 2);
  assert.equal((await db.query(`select count(*)::int as n from x_runs where error = 'stalled' and pass = 'fresh'`)).rows[0].n, 1);

  // Poll 2 (15 min later, same UTC day -> wall-clock defaultSince shifted by 15 min): still skipped and logged once.
  const logs: string[] = [];
  const prevLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  let poll2Calls = 0;
  try {
    await pollX(db, {
      read: async () => { poll2Calls++; return { raw: [], cost_usd: null }; },
      now: () => Date.parse('2026-12-11T12:15:00Z'),
      env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '50' },
    });
  } finally {
    console.log = prevLog;
  }
  assert.equal(poll2Calls, 0);
  assert.equal(logs.filter((l) => l.includes('stalled')).length, 1);
  assert.equal((await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0].newest_at, null);

  // Poll 3 (next UTC day): retried and initializes cursor.
  let poll3Calls = 0;
  await pollX(db, {
    read: async () => { poll3Calls++; return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-12T00:05:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '50' },
  });
  assert.ok(poll3Calls >= 1);
  const row = (await db.query(`select newest_at from x_accounts where handle = 'ann'`)).rows[0];
  assert.deepEqual(row.newest_at, new Date('2026-12-11T23:50:00Z'));
}));

test('a horizon-clamped backfill window that stalls is skipped later the same UTC day', () => withSchema('x_read_horizon_stall_skip', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  // backfilled_to = now - 28d so windowStart = horizon = now - 30d shifts with wall-clock now.
  const initialFloor = new Date('2026-11-13T12:00:00Z');
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to)
     values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T11:30:00Z', $1)`,
    [initialFloor],
  );

  // Poll 1: fresh returns empty; horizon-clamped backfill window stalls.
  let poll1BfCalls = 0;
  await pollX(db, {
    read: async (_handles, _since, _maxItems, until) => {
      if (!until) return { raw: [], cost_usd: null };
      poll1BfCalls++;
      return {
        raw: [
          rawRow({ id: `hs-${poll1BfCalls}a`, handle: 'ann', text: 'a', createdAt: 'Thu Nov 12 12:00:00 +0000 2026' }),
          rawRow({ id: `hs-${poll1BfCalls}b`, handle: 'ann', text: 'b', createdAt: 'Thu Nov 12 12:00:00 +0000 2026' }),
        ],
        cost_usd: null,
      };
    },
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' },
  });
  assert.equal(poll1BfCalls, 2);
  assert.equal((await db.query(`select count(*)::int as n from x_runs where error = 'stalled' and pass = 'backfill'`)).rows[0].n, 1);

  // Poll 2 (15 min later, same UTC day -> horizon shifted by 15 min): fresh runs, backfill is skipped and logged once.
  const logs: string[] = [];
  const prevLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  let poll2FreshCalls = 0;
  let poll2BfCalls = 0;
  try {
    await pollX(db, {
      read: async (_handles, _since, _maxItems, until) => {
        if (!until) poll2FreshCalls++;
        else poll2BfCalls++;
        return { raw: [], cost_usd: null };
      },
      now: () => Date.parse('2026-12-11T12:15:00Z'),
      env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' },
    });
  } finally {
    console.log = prevLog;
  }
  assert.equal(poll2FreshCalls, 1);
  assert.equal(poll2BfCalls, 0);
  assert.equal(logs.filter((l) => l.includes('stalled')).length, 1);
  const floorSameDay = (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0].backfilled_to;
  assert.deepEqual(floorSameDay, initialFloor);

  // Poll 3 (next UTC day): retried and completes to the new horizon.
  let poll3BfCalls = 0;
  await pollX(db, {
    read: async (_handles, _since, _maxItems, until) => {
      if (until) poll3BfCalls++;
      return { raw: [], cost_usd: null };
    },
    now: () => Date.parse('2026-12-12T00:05:00Z'),
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '600' },
  });
  assert.equal(poll3BfCalls, 1);
  const floorNextDay = (await db.query(`select backfilled_to from x_accounts where handle = 'ann'`)).rows[0].backfilled_to;
  assert.deepEqual(floorNextDay, new Date('2026-11-12T00:05:00Z'));
}));

test('20 followed people produce 2 batches of at most 15 handles sorted by cursor', () => withSchema('x_read_batch', async (db) => {
  await seedXSource(db);
  for (let i = 1; i <= 20; i++) {
    const id = `p:u${String(i).padStart(2, '0')}`;
    const handle = `user${String(i).padStart(2, '0')}`;
    await db.query(
      `insert into entities (id, type, name, meta) values ($1, 'person', $2, $3::jsonb)`,
      [id, `User ${i}`, JSON.stringify({ follow: true, x_handle: handle })],
    );
  }
  // Give the first 5 entities existing cursors so the 15 cursor-less ones come first.
  const c1 = new Date('2026-12-11T08:00:00Z');
  const c2 = new Date('2026-12-11T09:00:00Z');
  for (let i = 1; i <= 5; i++) {
    const id = `p:u${String(i).padStart(2, '0')}`;
    const handle = `user${String(i).padStart(2, '0')}`;
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, newest_at) values ($1, $2, $3, 'seed', $4)`,
      [handle, `User ${i}`, id, i === 1 ? c1 : c2],
    );
  }

  const calls: { handles: string[]; since: Date; until: Date | undefined }[] = [];
  const read: Reader = async (handles, since, _max, until) => {
    calls.push({ handles, since, until });
    return { raw: [], cost_usd: null };
  };

  const nowMs = Date.parse('2026-12-11T12:00:00Z');
  await pollX(db, { read, now: () => nowMs, env: {} });

  // Fresh pass runs both batches first (batch 1: 15 new handles last 7d; batch 2: 5 existing handles since c1),
  // then backfill pass walks the 15 new handles backwards across 4 windows to now - 30d.
  assert.equal(calls.length, 6);
  assert.equal(calls[0].handles.length, 15);
  assert.deepEqual(calls[0].since, new Date(nowMs - 7 * 86_400_000));
  assert.equal(calls[0].until, undefined);
  assert.equal(calls[1].handles.length, 5);
  assert.deepEqual(calls[1].since, c1);
  assert.equal(calls[1].until, undefined);
  assert.equal(calls[2].handles.length, 15);
  assert.deepEqual(calls[2].since, new Date(nowMs - 14 * 86_400_000));
  assert.deepEqual(calls[2].until, new Date(nowMs - 7 * 86_400_000));
  assert.deepEqual(calls[5].since, new Date(nowMs - 30 * 86_400_000));
  for (const c of calls) {
    assert.ok(buildQuery(c.handles, c.since, new Date(nowMs)).length <= 500);
  }
}));

test('chunkBatches splits further when a query would exceed 500 characters', () => {
  const longPeople = Array.from({ length: 15 }, (_, i) => ({
    handle: `long_handle_${String(i).padStart(2, '0')}_${'a'.repeat(20)}`,
  }));
  const batches = chunkBatches(longPeople);
  assert.ok(batches.length >= 2, `expected >1 batch, got ${batches.length}`);
  assert.equal(batches.reduce((n, b) => n + b.length, 0), 15);
  const t0 = new Date('2026-12-10T00:00:00Z');
  const t1 = new Date('2026-12-11T00:00:00Z');
  for (const b of batches) {
    assert.ok(b.length <= 15);
    assert.ok(buildQuery(b.map((p) => p.handle), t0, t1).length <= 500);
  }
});

test('invalid followed handles are dropped, logged once per pollX, and left out of every query', () => withSchema('x_read_bad_handle', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:good', 'person', 'Good User', '{"follow": true, "x_handle": "@Good_User_1"}'::jsonb),
      ('p:inject', 'person', 'Inject', '{"follow": true, "x_handle": "ann OR from:evil"}'::jsonb),
      ('p:long', 'person', 'Too Long', '{"follow": true, "x_handle": "sixteen_chars_16"}'::jsonb),
      ('p:dash', 'person', 'Has Dash', '{"follow": true, "x_handle": "bad-handle"}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, newest_at)
     values ('good_user_1', 'Good User', 'p:good', 'seed', '2026-12-11T00:00:00Z')`,
  );

  const logs: string[] = [];
  const prevLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));

  const seenHandles: string[][] = [];
  const read: Reader = async (handles) => {
    seenHandles.push(handles);
    return { raw: [], cost_usd: null };
  };

  try {
    await pollX(db, { read, now: () => Date.parse('2026-12-11T12:00:00Z'), env: {} });
  } finally {
    console.log = prevLog;
  }

  assert.deepEqual(seenHandles, [['good_user_1']]);
  assert.equal(logs.filter((l) => l.includes('p:inject')).length, 1);
  assert.equal(logs.filter((l) => l.includes('p:long')).length, 1);
  assert.equal(logs.filter((l) => l.includes('p:dash')).length, 1);
}));

test('apifyReader sends Bearer auth and never leaks the token in a thrown error', async () => {
  const token = 'apify_super_secret_token_xyz123';
  const origFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(`upstream failure echoing ${token} ${'x'.repeat(300)}`, { status: 500 });
  }) as typeof fetch;

  try {
    const read = apifyReader({ APIFY_TOKEN: token });
    const since = new Date('2026-12-10T00:00:00Z');
    const until = new Date('2026-12-11T00:00:00Z');

    let thrown: Error | null = null;
    try {
      await read(['ann', 'bob'], since, 50, until);
    } catch (err) {
      thrown = err as Error;
    }

    assert.ok(thrown, 'expected apifyReader to throw on HTTP 500');
    assert.ok(thrown.message.includes('500'), `expected status 500 in error: ${thrown.message}`);
    assert.equal(thrown.message.includes(token), false, 'token must never appear in thrown error');
    const bodyPart = thrown.message.replace(/^Apify HTTP 500:\s*/, '');
    assert.ok(bodyPart.length <= 200, `body snippet exceeded 200 chars (${bodyPart.length})`);

    assert.equal(
      capturedUrl,
      'https://api.apify.com/v2/acts/kaitoeasyapi~twitter-x-data-tweet-scraper-pay-per-result-cheapest/run-sync-get-dataset-items',
    );
    assert.equal(capturedUrl.includes(token), false, 'token must never appear in URL');
    assert.equal((capturedInit?.headers as Record<string, string>)?.authorization, `Bearer ${token}`);
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      searchTerms: ['(from:ann OR from:bob) -filter:replies since:2026-12-10_00:00:00_UTC until:2026-12-11_00:00:00_UTC'],
      queryType: 'Latest',
      maxItems: 50,
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('pollOnce runs and awaits X when awaitX is true and swallows errors', () => withSchema('x_poll_once', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_accounts (handle, name, entity_id, origin, newest_at) values ('ann', 'Ann Lee', 'p:ann', 'seed', '2026-12-11T00:00:00Z')`);

  const origFetch = globalThis.fetch;
  const origToken = process.env.APIFY_TOKEN;
  const origEvery = process.env.FIBER_X_EVERY_MS;
  let hits = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith('/usage/monthly')) {
      return new Response(
        JSON.stringify({
          data: {
            usageCycle: { startAt: '2026-12-01T00:00:00.000Z', endAt: '2027-01-01T00:00:00.000Z' },
            totalUsageCreditsUsdAfterVolumeDiscount: 0.01,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    hits++;
    if (hits === 1) {
      return new Response(
        JSON.stringify([rawRow({ id: '901', handle: 'ann', text: 'hello via pollOnce', createdAt: 'Fri Dec 11 11:30:00 +0000 2026' })]),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('boom', { status: 502 });
  }) as typeof fetch;

  try {
    process.env.APIFY_TOKEN = 'test_token_for_poll_once';
    delete process.env.FIBER_X_EVERY_MS;
    const t0 = Date.parse('2026-12-11T12:00:00Z');

    await pollOnce(db, () => t0, { awaitX: true });
    assert.equal(hits, 1);
    assert.equal((await db.query(`select count(*)::int as n from items where source_id = 'x'`)).rows[0].n, 1);

    // Throttled before FIBER_X_VIP_EVERY_MS (15m); VIP tier fires at +15m; full cycle fires at +60m.
    await pollOnce(db, () => t0 + 300_000, { awaitX: true });
    assert.equal(hits, 1);
    await pollOnce(db, () => t0 + 900_000, { awaitX: true });
    assert.equal(hits, 2);

    // After 60 minutes, full cycle runs again; HTTP 502 is recorded and does not reject pollOnce.
    await pollOnce(db, () => t0 + 3_600_000, { awaitX: true });
    assert.equal(hits, 3);

    // Without awaitX, pollOnce returns before a slow fetch finishes and the in-flight guard blocks a second run.
    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      globalThis.fetch = (async () => {
        hits++;
        resolve();
        await new Promise<void>((r) => { releaseFetch = r; });
        return new Response('[]', { status: 201, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
    });
    const t2 = t0 + 7_200_000;
    await pollOnce(db, () => t2);
    await fetchStarted;
    assert.equal(hits, 4);
    await pollOnce(db, () => t2 + 3_600_000);
    assert.equal(hits, 4);
    releaseFetch();
    await pollOnce(db, () => t2, { awaitX: true });
    assert.equal((await db.query(`select poll_error from sources where id = 'x'`)).rows[0].poll_error, null);
    assert.equal((await db.query(`select count(*)::int as n from x_runs where pass = 'fresh'`)).rows[0].n, 4);
    assert.equal((await db.query(`select count(*)::int as n from x_runs where pass = 'topic'`)).rows[0].n, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (origToken === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = origToken;
    if (origEvery === undefined) delete process.env.FIBER_X_EVERY_MS;
    else process.env.FIBER_X_EVERY_MS = origEvery;
  }
}));

test('the reader reads x_accounts, not entities', () => withSchema('x_read_crowd_accounts', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('cg:bitcoin', 'asset', 'Bitcoin', '{}'::jsonb)`);
  await db.query(`insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci')`);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status, newest_at) values
      ('foo', 'Foo Bar', null, 'auto', 'active', '2026-12-11T00:00:00Z'),
      ('bar', null, null, 'auto', 'active', '2026-12-11T00:00:00Z'),
      ('baz', null, null, 'auto', 'active', '2026-12-11T00:00:00Z'),
      ('cached', null, null, 'auto', 'active', '2026-12-11T00:00:00Z')`,
  );
  await db.query(`insert into x_authors (handle, name) values ('cached', 'Cached Author')`);

  const now = () => Date.parse('2026-12-11T12:00:00Z');
  const read: Reader = async () => ({
    raw: [
      rawRow({
        id: '1001',
        handle: 'Foo',
        text: 'Bitcoin demand is accelerating.',
        createdAt: 'Fri Dec 11 11:30:00 +0000 2026',
        likeCount: 17,
        authorName: 'Foo Ignored',
        authorFollowers: 5000,
        authorAutomated: false,
        authorCreatedAt: 'Tue Mar 01 10:00:00 +0000 2016',
      }),
      rawRow({
        id: '1002',
        handle: 'bar',
        text: 'Good morning coffee.',
        createdAt: 'Fri Dec 11 11:20:00 +0000 2026',
        likeCount: 42,
        authorName: 'Bar Display',
        authorFollowers: 2500,
      }),
      rawRow({
        id: '1003',
        handle: 'baz',
        text: 'Just hanging out.',
        createdAt: 'Fri Dec 11 11:10:00 +0000 2026',
      }),
      rawRow({
        id: '1004',
        handle: 'cached',
        text: 'Checking cached name.',
        createdAt: 'Fri Dec 11 11:05:00 +0000 2026',
        likeCount: 3,
      }),
    ],
    cost_usd: null,
  });

  const res = await pollX(db, { read, now, env: {} });
  assert.deepEqual(res, { runs: 1, stored: 4, dropped: 0, capped: false });

  const items = (await db.query(
    `select author_id, x_handle, likes, title, triage from items order by x_handle`,
  )).rows;
  assert.deepEqual(items, [
    { author_id: null, x_handle: 'bar', likes: 42, title: 'Bar Display on X', triage: 'out' },
    { author_id: null, x_handle: 'baz', likes: 0, title: 'baz on X', triage: 'out' },
    { author_id: null, x_handle: 'cached', likes: 3, title: 'Cached Author on X', triage: 'out' },
    { author_id: null, x_handle: 'foo', likes: 17, title: 'Foo Bar on X', triage: 'in' },
  ]);

  const authors = (await db.query(
    `select handle, name, followers, automated, created_at from x_authors order by handle`,
  )).rows;
  assert.deepEqual(authors, [
    { handle: 'bar', name: 'Bar Display', followers: 2500, automated: false, created_at: null },
    { handle: 'baz', name: null, followers: null, automated: false, created_at: null },
    { handle: 'cached', name: 'Cached Author', followers: null, automated: false, created_at: null },
    { handle: 'foo', name: 'Foo Ignored', followers: 5000, automated: false, created_at: new Date('2016-03-01T10:00:00Z') },
  ]);

  assert.equal((await db.query(`select count(*)::int as n from x_cursors`)).rows[0].n, 0);
}));

test('removed accounts are not read', () => withSchema('x_read_removed', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
      ('p:gone', 'person', 'Gone Seed', '{"follow": true, "x_handle": "gone"}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status, newest_at) values
      ('gone', 'Gone Seed', 'p:gone', 'seed', 'removed', '2026-12-11T00:00:00Z'),
      ('gone_auto', 'Gone Auto', null, 'auto', 'removed', '2026-12-11T00:00:00Z'),
      ('kept', 'Kept Auto', null, 'auto', 'active', '2026-12-11T00:00:00Z')`,
  );

  const seenHandles: string[][] = [];
  const read: Reader = async (handles) => {
    seenHandles.push(handles);
    return { raw: [], cost_usd: null };
  };

  await pollX(db, { read, now: () => Date.parse('2026-12-11T12:00:00Z'), env: {} });
  assert.deepEqual(seenHandles, [['kept']]);
}));

test('dormant accounts are read once per UTC day', () => withSchema('x_read_dormant_daily', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status, newest_at, read_at) values
      ('active1', 'Active One', null, 'auto', 'active', '2026-12-11T00:00:00Z', null),
      ('sleepy', 'Sleepy User', null, 'auto', 'dormant', '2026-12-11T00:00:00Z', null)`,
  );

  // An error does not update read_at, so the dormant account stays eligible later the same UTC day.
  await pollX(db, {
    read: async () => { throw new Error('apify transient'); },
    now: () => Date.parse('2026-12-11T09:00:00Z'),
    env: {},
  });
  assert.equal((await db.query(`select read_at from x_accounts where handle = 'sleepy'`)).rows[0].read_at, null);

  const call1: string[][] = [];
  await pollX(db, {
    read: async (handles) => { call1.push(handles); return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-11T10:00:00Z'),
    env: {},
  });
  assert.deepEqual(call1, [['active1', 'sleepy']]);

  const call2: string[][] = [];
  await pollX(db, {
    read: async (handles) => { call2.push(handles); return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-11T11:00:00Z'),
    env: {},
  });
  assert.deepEqual(call2, [['active1']]);

  const call3: string[][] = [];
  await pollX(db, {
    read: async (handles) => { call3.push(handles); return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-12T00:05:00Z'),
    env: {},
  });
  // sleepy has an older newest_at than active1 (since active1 was polled again at 11:00Z), so sleepy sorts first.
  assert.deepEqual(call3, [['sleepy', 'active1']]);

  // Next UTC day: a capped read still updates read_at for every account in the batch.
  const t3 = Date.parse('2026-12-13T08:00:00Z');
  const capped = await pollX(db, {
    read: async () => ({
      raw: [rawRow({ id: 'cap-1', handle: 'active1', text: 'busy', createdAt: 'Sun Dec 13 07:30:00 +0000 2026' })],
      cost_usd: null,
    }),
    now: () => t3,
    env: { FIBER_X_DAILY_MAX: '2', FIBER_X_RUN_MAX: '1' },
  });
  assert.equal(capped.capped, true);
  assert.deepEqual(
    (await db.query(`select read_at from x_accounts where handle = 'sleepy'`)).rows[0].read_at,
    new Date(t3),
  );
}));

test('a stored post makes a dormant account active', () => withSchema('x_read_dormant_revive', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status, newest_at, read_at) values
      ('sleepy', 'Sleepy User', null, 'auto', 'dormant', '2026-12-11T00:00:00Z', null)`,
  );

  await pollX(db, {
    read: async () => ({
      raw: [rawRow({ id: '2001', handle: 'sleepy', text: 'Back online!', createdAt: 'Fri Dec 11 09:30:00 +0000 2026', likeCount: 5 })],
      cost_usd: null,
    }),
    now: () => Date.parse('2026-12-11T10:00:00Z'),
    env: {},
  });

  const status = (await db.query(`select status from x_accounts where handle = 'sleepy'`)).rows[0].status;
  assert.equal(status, 'active');

  // Now active, so a second poll on the same UTC day reads it again.
  const call2: string[][] = [];
  await pollX(db, {
    read: async (handles) => { call2.push(handles); return { raw: [], cost_usd: null }; },
    now: () => Date.parse('2026-12-11T11:00:00Z'),
    env: {},
  });
  assert.deepEqual(call2, [['sleepy']]);
}));

test('backfill only reads seed accounts', () => withSchema('x_read_backfill_seeds_only', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status, newest_at, backfilled_to) values
      ('seeduser', 'Seed User', null, 'seed', 'active', null, null),
      ('autonew', 'Auto New', null, 'auto', 'active', null, null),
      ('autofloor', 'Auto Floor', null, 'auto', 'active', '2026-12-11T10:00:00Z', '2026-12-04T12:00:00Z')`,
  );

  const read: Reader = async () => ({ raw: [], cost_usd: null });
  await pollX(db, { read, now: () => Date.parse('2026-12-11T12:00:00Z'), env: {} });

  const bfRuns = (await db.query(`select handles from x_runs where pass = 'backfill'`)).rows as { handles: string[] }[];
  assert.ok(bfRuns.length >= 1, 'expected seeduser to be backfilled');
  for (const r of bfRuns) {
    assert.deepEqual(r.handles, ['seeduser']);
  }

  const freshRuns = (await db.query(`select handles from x_runs where pass = 'fresh'`)).rows as { handles: string[] }[];
  const freshHandles = new Set(freshRuns.flatMap((r) => r.handles));
  assert.ok(freshHandles.has('seeduser'));
  assert.ok(freshHandles.has('autonew'));
  assert.ok(freshHandles.has('autofloor'));
}));

test('pollOnce with awaitX runs topic search and growth once per UTC day', () => withSchema('x_poll_once_daily_passes', async (db) => {
  await seedXSource(db);
  const DAY_MS = 86_400_000;
  const nowUtc = new Date();
  const todayMidnight = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());
  // Yesterday 18:00Z is > 1h after x_poll_once's xAt (2026-12-11T14:00Z), and Postgres now() is >= both utcMidnight(day1) and utcMidnight(day2).
  const day1 = todayMidnight - 6 * 3_600_000;
  const day2 = todayMidnight + 12 * 3_600_000;

  await db.query(
    `insert into entities (id, type, name, meta, created_at) values
       ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb, $1),
       ('t:etf', 'topic', 'SOL ETF', '{}'::jsonb, $1)`,
    [new Date(day1 - DAY_MS)],
  );
  await db.query(`insert into entity_aliases (entity_id, alias, mode) values ('t:etf', 'SOL ETF', 'word_ci')`);
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status, added_at, newest_at) values
       ('ann', 'Ann Lee', 'p:ann', 'seed', 'active', $1, $2)`,
    [new Date(day1 - 10 * DAY_MS), new Date(day1 - 3_600_000)],
  );

  const origFetch = globalThis.fetch;
  const origToken = process.env.APIFY_TOKEN;
  const origEvery = process.env.FIBER_X_EVERY_MS;

  let latestCalls = 0;
  let topCalls = 0;
  let usageCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/usage/monthly')) {
      usageCalls++;
      return new Response(
        JSON.stringify({
          data: {
            usageCycle: { startAt: new Date(day1 - 10 * DAY_MS).toISOString(), endAt: new Date(day2 + 20 * DAY_MS).toISOString() },
            totalUsageCreditsUsdAfterVolumeDiscount: 0.0001,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { queryType?: string };
    if (body.queryType === 'Latest') {
      latestCalls++;
      return new Response('[]', { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (body.queryType === 'Top') {
      topCalls++;
      const row =
        topCalls === 1
          ? rawRow({
              id: 'topic-day1',
              handle: 'day1voice',
              text: 'Huge SOL ETF inflows today',
              createdAt: new Date(day1 - 3_600_000).toUTCString(),
              likeCount: 60,
              authorName: 'Day One Voice',
              authorFollowers: 5000,
              authorAutomated: false,
              authorCreatedAt: '2020-01-01T00:00:00Z',
            })
          : rawRow({
              id: 'topic-day2',
              handle: 'day2voice',
              text: 'Another SOL ETF milestone',
              createdAt: new Date(day2 - 3_600_000).toUTCString(),
              likeCount: 75,
              authorName: 'Day Two Voice',
              authorFollowers: 8000,
              authorAutomated: false,
              authorCreatedAt: '2020-01-01T00:00:00Z',
            });
      return new Response(JSON.stringify([row]), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected queryType: ${body.queryType}`);
  }) as typeof fetch;

  try {
    process.env.APIFY_TOKEN = 'test_token_for_daily_passes';
    delete process.env.FIBER_X_EVERY_MS;

    // Day 1, 18:00Z: pollX + searchTopicsOnce + growCrowd + markDormant + checkApifyUsage all run.
    await pollOnce(db, () => day1, { awaitX: true });
    assert.equal(latestCalls, 1);
    assert.equal(topCalls, 1);
    assert.equal(usageCalls, 1);

    const accountsAfter1 = (
      await db.query(`select handle, origin, status from x_accounts order by handle`)
    ).rows;
    assert.deepEqual(accountsAfter1, [
      { handle: 'ann', origin: 'seed', status: 'active' },
      { handle: 'day1voice', origin: 'auto', status: 'active' },
    ]);

    // Same UTC day, +1 hour: pollX runs again, topic search and usage check are skipped (already ran today).
    await pollOnce(db, () => day1 + 3_600_000, { awaitX: true });
    assert.equal(latestCalls, 2);
    assert.equal(topCalls, 1);
    assert.equal(usageCalls, 1);

    // Next UTC day: pollX succeeds with zero posts (advancing staleuser.newest_at), and staleuser still goes dormant.
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, status, added_at, newest_at) values
         ('staleuser', 'Stale User', null, 'auto', 'active', $1, $2)`,
      [new Date(day2 - 45 * DAY_MS), new Date(day2 - 3_600_000)],
    );
    await pollOnce(db, () => day2, { awaitX: true });
    assert.equal(latestCalls, 3);
    assert.equal(topCalls, 2);
    assert.equal(usageCalls, 2);
    assert.equal((await db.query(`select count(*)::int as n from x_usage_checks`)).rows[0].n, 2);

    const staleRow = (
      await db.query(`select status, newest_at from x_accounts where handle = 'staleuser'`)
    ).rows[0];
    assert.equal(staleRow.status, 'dormant');
    assert.deepEqual(staleRow.newest_at, new Date(day2 - 900_000));

    const accountsAfterDay2 = (
      await db.query(`select handle, origin, status from x_accounts order by handle`)
    ).rows;
    assert.deepEqual(accountsAfterDay2, [
      { handle: 'ann', origin: 'seed', status: 'active' },
      { handle: 'day1voice', origin: 'auto', status: 'active' },
      { handle: 'day2voice', origin: 'auto', status: 'active' },
      { handle: 'staleuser', origin: 'auto', status: 'dormant' },
    ]);
  } finally {
    globalThis.fetch = origFetch;
    if (origToken === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = origToken;
    if (origEvery === undefined) delete process.env.FIBER_X_EVERY_MS;
    else process.env.FIBER_X_EVERY_MS = origEvery;
  }
}));
