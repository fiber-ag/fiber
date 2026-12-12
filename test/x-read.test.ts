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
    author: { userName: o.handle },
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
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:ann', '2026-12-11T00:00:00Z')`);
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
  assert.ok(quote.body.includes('(quoting https://x.com/other/status/5)'));

  const mentions = (await db.query(`select item_id, entity_id from item_mentions order by item_id`)).rows;
  assert.deepEqual(mentions.filter((m) => m.item_id === coffee.id), []);
  assert.deepEqual(mentions.filter((m) => m.item_id === btc.id), [{ item_id: btc.id, entity_id: 'cg:bitcoin' }]);

  const runs = (await db.query(`select items, cost_usd, error from x_runs`)).rows;
  assert.deepEqual(runs, [{ items: 4, cost_usd: null, error: null }]);
}));

test('retweets and replies store nothing', () => withSchema('x_read_drop', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:ann', '2026-12-11T00:00:00Z')`);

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

test('first read goes back 90 days in 7-day forward windows and advances cursor after each window', () => withSchema('x_read_90d', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  const calls: { since: Date; until: Date | undefined; cursorBefore: Date | null }[] = [];
  const read: Reader = async (_handles, since, _maxItems, until) => {
    const cursorBefore = (await db.query(`select newest_at from x_cursors where entity_id = 'p:ann'`)).rows[0]?.newest_at ?? null;
    calls.push({ since, until, cursorBefore });
    return { raw: [], cost_usd: null };
  };

  await pollX(db, { read, now: () => Date.parse('2026-12-11T00:00:00Z'), env: {} });

  // (a) First call gets since = now - 90d and until = since + 7d.
  assert.deepEqual(calls[0].since, new Date('2026-09-12T00:00:00Z'));
  assert.deepEqual(calls[0].until, new Date('2026-09-19T00:00:00Z'));
  assert.equal(calls[0].cursorBefore, null);

  // (b) Complete empty first window moves cursor in DB to since + 7d, and call 2 starts there.
  assert.deepEqual(calls[1].cursorBefore, new Date('2026-09-19T00:00:00Z'));
  assert.deepEqual(calls[1].since, new Date('2026-09-19T00:00:00Z'));
  assert.deepEqual(calls[1].until, new Date('2026-09-26T00:00:00Z'));

  // 90 days / 7 days = 13 windows; final window reaches readStart so until is omitted.
  assert.equal(calls.length, 13);
  assert.equal(calls.at(-1)!.until, undefined);
  const finalCursor = (await db.query(`select newest_at from x_cursors where entity_id = 'p:ann'`)).rows[0].newest_at;
  assert.deepEqual(finalCursor, new Date('2026-12-10T23:00:00Z'));
}));

test('daily cap across multiple UTC days keeps advancing backfill forward without restarting', () => withSchema('x_read_multiday', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  // One post in each of the first five 7-day windows starting from 2026-09-12T12:00:00Z.
  const timeline = [
    { id: 'd1', at: new Date('2026-09-15T12:00:00Z') },
    { id: 'd2', at: new Date('2026-09-22T12:00:00Z') },
    { id: 'd3', at: new Date('2026-09-29T12:00:00Z') },
    { id: 'd4', at: new Date('2026-10-06T12:00:00Z') },
    { id: 'd5', at: new Date('2026-10-13T12:00:00Z') },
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

  const getCursor = async () => (await db.query(`select newest_at from x_cursors where entity_id = 'p:ann'`)).rows[0]?.newest_at ?? null;

  // Day 1: cap = 3 allows window 1 (1 item, completes) and window 2 (1 item, completes);
  // window 3 asks for n=1 and gets 1 item -> incomplete at cap, cursor stays at end of window 2 (Sep 26).
  const day1Calls: { since: Date; until: Date | undefined }[] = [];
  const day1 = await pollX(db, {
    read: makeReader(day1Calls),
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '3', FIBER_X_RUN_MAX: '5', FIBER_X_WINDOW_DAYS: '7' },
  });
  assert.equal(day1.capped, true);
  assert.equal(day1.stored, 3);
  const cursorAfterDay1 = await getCursor();
  assert.deepEqual(cursorAfterDay1, new Date('2026-09-26T12:00:00Z'));

  // Day 2 (next UTC day): cap resets; starts right at Sep 26 (never restarts from newest or Sep 12) and advances to Oct 10.
  const day2Calls: { since: Date; until: Date | undefined }[] = [];
  const day2 = await pollX(db, {
    read: makeReader(day2Calls),
    now: () => Date.parse('2026-12-12T12:00:00Z'),
    env: { FIBER_X_DAILY_MAX: '3', FIBER_X_RUN_MAX: '5', FIBER_X_WINDOW_DAYS: '7' },
  });
  assert.equal(day2.capped, true);
  assert.deepEqual(day2Calls[0].since, new Date('2026-09-26T12:00:00Z'));
  assert.deepEqual(day2Calls[0].until, new Date('2026-10-03T12:00:00Z'));
  const cursorAfterDay2 = await getCursor();
  assert.deepEqual(cursorAfterDay2, new Date('2026-10-10T12:00:00Z'));
  assert.ok(cursorAfterDay2.getTime() > cursorAfterDay1.getTime());
  // d3 was deduplicated on re-read; d1..d5 are each stored once.
  assert.equal((await db.query(`select count(*)::int as n from items`)).rows[0].n, 5);
}));

test('the cursor moves only forward and only after storing', () => withSchema('x_read_cursor', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);

  const tNow = Date.parse('2026-12-11T12:00:00Z');
  const getCursor = async () => (await db.query(`select newest_at from x_cursors where entity_id = 'p:ann'`)).rows[0]?.newest_at ?? null;

  // (i) A run that throws leaves the cursor unchanged (still absent) and logs x_runs.error.
  const failingRead: Reader = async () => { throw new Error('apify down'); };
  await pollX(db, { read: failingRead, now: () => tNow, env: {} });
  assert.equal(await getCursor(), null);
  const errRuns = (await db.query(`select error from x_runs`)).rows;
  assert.deepEqual(errRuns, [{ error: 'apify down' }]);

  // (ii) A complete empty read walks forward and ends at now - 1h.
  const emptyRead: Reader = async () => ({ raw: [], cost_usd: null });
  await pollX(db, { read: emptyRead, now: () => tNow, env: {} });
  assert.deepEqual(await getCursor(), new Date('2026-12-11T11:00:00Z'));

  // (i) Again with an existing cursor: a run that throws leaves the existing cursor unchanged.
  await pollX(db, { read: failingRead, now: () => tNow + 600_000, env: {} });
  assert.deepEqual(await getCursor(), new Date('2026-12-11T11:00:00Z'));

  // (iii) A complete read with a post at T > now - 1h sets the cursor to T.
  const postTime = new Date('2026-12-11T11:45:00Z');
  const postRead: Reader = async () => ({
    raw: [rawRow({ id: '301', handle: 'ann', text: 'hello', createdAt: postTime.toUTCString() })],
    cost_usd: null,
  });
  await pollX(db, { read: postRead, now: () => tNow, env: {} });
  assert.deepEqual(await getCursor(), postTime);

  // (iv) An existing cursor later than all candidate values (now - 1h and post time) never moves back.
  const futureCursor = new Date('2026-12-11T15:00:00Z');
  await db.query(`update x_cursors set newest_at = $1 where entity_id = 'p:ann'`, [futureCursor]);
  await pollX(db, { read: postRead, now: () => tNow, env: {} });
  assert.deepEqual(await getCursor(), futureCursor);
}));

test('an overlapping run stores a post once even if handle casing changes', () => withSchema('x_read_overlap', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:ann', '2026-12-11T00:00:00Z')`);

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

test('paging fetches older windows until fewer than FIBER_X_RUN_MAX rows return', () => withSchema('x_read_paging', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:ann', '2026-12-11T00:00:00Z')`);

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
  const cursor = (await db.query(`select newest_at from x_cursors where entity_id = 'p:ann'`)).rows[0].newest_at;
  assert.deepEqual(cursor, new Date('2026-12-11T11:50:00Z'));
}));

test('incomplete paging leaves cursor unchanged when daily cap runs out mid-paging', () => withSchema('x_read_incomplete', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialCursor = new Date('2026-12-10T00:00:00Z');
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:ann', $1)`, [initialCursor]);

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
    env: { FIBER_X_RUN_MAX: '2', FIBER_X_DAILY_MAX: '3' },
  });

  assert.equal(res.capped, true);
  assert.equal(res.runs, 2);
  assert.equal(res.stored, 3);
  const cursor = (await db.query(`select newest_at from x_cursors where entity_id = 'p:ann'`)).rows[0].newest_at;
  assert.deepEqual(cursor, initialCursor);
  assert.equal((await db.query(`select poll_error from sources where id = 'x'`)).rows[0].poll_error, 'daily cap reached');
}));

test('non-decreasing oldest timestamp stops paging as incomplete and leaves cursor unchanged', () => withSchema('x_read_stall', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": "ann"}'::jsonb)`);
  const initialCursor = new Date('2026-12-10T00:00:00Z');
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:ann', $1)`, [initialCursor]);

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
  const cursor = (await db.query(`select newest_at from x_cursors where entity_id = 'p:ann'`)).rows[0].newest_at;
  assert.deepEqual(cursor, initialCursor);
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
    await db.query(`insert into x_cursors (entity_id, newest_at) values ($1, $2)`, [id, i === 1 ? c1 : c2]);
  }

  const calls: { handles: string[]; since: Date; until: Date | undefined }[] = [];
  const read: Reader = async (handles, since, _max, until) => {
    calls.push({ handles, since, until });
    return { raw: [], cost_usd: null };
  };

  const nowMs = Date.parse('2026-12-11T12:00:00Z');
  await pollX(db, { read, now: () => nowMs, env: {} });

  // Batch 1 (15 cursor-less handles) walks 13 seven-day windows; batch 2 (5 handles with cursors today) runs 1 window.
  assert.equal(calls.length, 14);
  assert.equal(calls[0].handles.length, 15);
  assert.deepEqual(calls[0].since, new Date(nowMs - 90 * 86_400_000));
  assert.deepEqual(calls[0].until, new Date(nowMs - 83 * 86_400_000));
  assert.equal(calls[13].handles.length, 5);
  assert.deepEqual(calls[13].since, c1);
  assert.equal(calls[13].until, undefined);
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
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:good', '2026-12-11T00:00:00Z')`);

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
  await db.query(`insert into x_cursors (entity_id, newest_at) values ('p:ann', '2026-12-11T00:00:00Z')`);

  const origFetch = globalThis.fetch;
  const origToken = process.env.APIFY_TOKEN;
  const origEvery = process.env.FIBER_X_EVERY_MS;
  let hits = 0;

  globalThis.fetch = (async () => {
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
    process.env.FIBER_X_EVERY_MS = '900000';
    const t0 = Date.parse('2026-12-11T12:00:00Z');

    await pollOnce(db, () => t0, { awaitX: true });
    assert.equal(hits, 1);
    assert.equal((await db.query(`select count(*)::int as n from items where source_id = 'x'`)).rows[0].n, 1);

    // Throttled inside FIBER_X_EVERY_MS window.
    await pollOnce(db, () => t0 + 60_000, { awaitX: true });
    assert.equal(hits, 1);

    // After FIBER_X_EVERY_MS, runs again; HTTP 502 is recorded and does not reject pollOnce.
    await pollOnce(db, () => t0 + 900_000, { awaitX: true });
    assert.equal(hits, 2);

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
    const t2 = t0 + 1_800_000;
    await pollOnce(db, () => t2);
    await fetchStarted;
    assert.equal(hits, 3);
    await pollOnce(db, () => t2 + 1_000_000);
    assert.equal(hits, 3);
    releaseFetch();
    for (let i = 0; i < 100; i++) {
      const row = (await db.query(`select poll_error from sources where id = 'x'`)).rows[0];
      if (row.poll_error === null) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await db.query(`select count(*)::int as n from x_runs`)).rows[0].n, 3);
  } finally {
    globalThis.fetch = origFetch;
    if (origToken === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = origToken;
    if (origEvery === undefined) delete process.env.FIBER_X_EVERY_MS;
    else process.env.FIBER_X_EVERY_MS = origEvery;
  }
}));
