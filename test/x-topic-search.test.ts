import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemId } from '../src/rss.ts';
import { topicPassRanToday } from '../src/x/budget.ts';
import { apifySearcher, type Searcher } from '../src/x/read.ts';
import { buildTopicQuery, searchTopicsOnce } from '../src/x/topic-search.ts';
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
  authorFollowers?: number | null;
  authorAutomated?: boolean;
  authorCreatedAt?: string | null;
};

function rawRow(o: RawRowOpts) {
  return {
    type: 'tweet',
    id: o.id,
    url: `https://x.com/${o.handle.replace(/^@/, '')}/status/${o.id}`,
    text: o.text,
    createdAt: o.createdAt,
    isRetweet: o.isRetweet ?? false,
    isReply: o.isReply ?? false,
    isQuote: o.isQuote ?? false,
    retweeted_tweet: o.isRetweet ? { id: 'rt-src' } : null,
    quoted_tweet: o.isQuote && o.quotedUrl ? { url: o.quotedUrl, text: 'quoted text' } : null,
    likeCount: o.likeCount ?? 25,
    author: {
      userName: o.handle,
      name: o.authorName ?? '',
      followers: o.authorFollowers === undefined ? 2500 : o.authorFollowers,
      isAutomated: o.authorAutomated ?? false,
      createdAt: o.authorCreatedAt === undefined ? '2020-01-01T00:00:00Z' : o.authorCreatedAt,
    },
  };
}

const seedXSource = async (db: Parameters<Parameters<typeof withSchema>[1]>[0]) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)`);
};

test('buildTopicQuery quotes phrases and stays under 500 chars', () => {
  const since = new Date('2026-12-10T12:00:00Z');
  const q = buildTopicQuery(['p1', 'p2'], 20, since);
  assert.equal(q, '("p1" OR "p2") min_faves:20 -filter:replies since:2026-12-10_12:00:00_UTC');

  // Many phrases -> drops trailing phrases so the query stays <= 500 chars.
  const many = Array.from({ length: 40 }, (_, i) => `solana staking narrative phrase ${String(i + 1).padStart(2, '0')}`);
  const trimmed = buildTopicQuery(many, 20, since);
  assert.ok(trimmed.length <= 500, `expected <= 500 chars, got ${trimmed.length}`);
  assert.ok(trimmed.startsWith('("solana staking narrative phrase 01" OR "solana staking narrative phrase 02"'));
  assert.ok(trimmed.endsWith(') min_faves:20 -filter:replies since:2026-12-10_12:00:00_UTC'));
  assert.equal(trimmed.includes('phrase 40'), false);
});

test('apifySearcher sends Top query with Bearer auth and redacts token on error', async () => {
  assert.throws(() => apifySearcher({}), /APIFY_TOKEN/);

  const token = 'apify_secret_search_token_987';
  const origFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(`bad gateway ${token} ${'z'.repeat(300)}`, { status: 502 });
  }) as typeof fetch;

  try {
    const search = apifySearcher({ APIFY_TOKEN: token });
    const query = '("restaking") min_faves:20 -filter:replies since:2026-12-10_12:00:00_UTC';

    let thrown: Error | null = null;
    try {
      await search(query, 50);
    } catch (err) {
      thrown = err as Error;
    }

    assert.ok(thrown, 'expected apifySearcher to throw on HTTP 502');
    assert.ok(thrown.message.includes('502'));
    assert.equal(thrown.message.includes(token), false, 'token must never appear in error');
    const bodyPart = thrown.message.replace(/^Apify HTTP 502:\s*/, '');
    assert.ok(bodyPart.length <= 200);

    assert.equal(
      capturedUrl,
      'https://api.apify.com/v2/acts/kaitoeasyapi~twitter-x-data-tweet-scraper-pay-per-result-cheapest/run-sync-get-dataset-items',
    );
    assert.equal(capturedUrl.includes(token), false);
    assert.equal((capturedInit?.headers as Record<string, string>)?.authorization, `Bearer ${token}`);
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      searchTerms: [query],
      queryType: 'Top',
      maxItems: 50,
    });

    // Happy path returns parsed array and null cost_usd.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([{ id: '1' }]), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const ok = await search(query, 25);
    assert.deepEqual(ok, { raw: [{ id: '1' }], cost_usd: null });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('one search per live topic, retracted and alias-less topics skipped', () => withSchema('x_topic_live_only', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, meta, created_at) values
       ('t:live', 'topic', 'Live Topic', '{"status": "live"}'::jsonb, '2026-12-10T00:00:00Z'),
       ('t:retracted', 'topic', 'Retracted Topic', '{"status": "retracted"}'::jsonb, '2026-12-10T00:00:00Z'),
       ('t:no-aliases', 'topic', 'No Aliases Topic', '{"status": "live"}'::jsonb, '2026-12-10T00:00:00Z'),
       ('t:stale', 'topic', 'Stale Topic', '{"status": "live"}'::jsonb, '2026-11-01T00:00:00Z'),
       ('cg:bitcoin', 'asset', 'Bitcoin', '{}'::jsonb, '2026-12-10T00:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:live', 'liquid restaking', 'word_ci'),
       ('t:live', 'LRT yield', 'word_ci'),
       ('t:retracted', 'ghost phrase', 'word_ci'),
       ('t:stale', 'ancient meme', 'word_ci'),
       ('cg:bitcoin', 'Bitcoin', 'word_ci')`,
  );

  const queries: { query: string; maxItems: number }[] = [];
  const search: Searcher = async (query, maxItems) => {
    queries.push({ query, maxItems });
    return { raw: [], cost_usd: null };
  };

  const res = await searchTopicsOnce(db, { search, now: () => nowMs, env: {} });
  assert.deepEqual(res, { topics: 1, stored: 0, dropped: 0, capped: false });
  assert.deepEqual(queries, [
    {
      query: '("liquid restaking" OR "LRT yield") min_faves:20 -filter:replies since:2026-12-10_12:00:00_UTC',
      maxItems: 50,
    },
  ]);

  const runs = (await db.query(`select handles, items, cost_usd::float8 as cost_usd, error, pass from x_runs`)).rows;
  assert.deepEqual(runs, [
    { handles: ['topic:t:live'], items: 0, cost_usd: 0, error: null, pass: 'topic' },
  ]);
}));

test('active topic ordering and 14-day window across crowd X items, non-X items, and topic creation', () => withSchema('x_topic_activity_order', async (db) => {
  await seedXSource(db);
  await db.query(`insert into sources (id, kind, url, tier) values ('rss-blog', 'rss', 'https://blog.example.com/feed', 1)`);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, meta, created_at) values
       ('t:created-recent', 'topic', 'Created Recent', '{}'::jsonb, '2026-12-05T00:00:00Z'),
       ('t:article-recent', 'topic', 'Article Recent', '{}'::jsonb, '2026-11-01T00:00:00Z'),
       ('t:crowd-recent', 'topic', 'Crowd Recent', '{}'::jsonb, '2026-11-01T00:00:00Z'),
       ('t:dormant-recent', 'topic', 'Dormant Recent', '{}'::jsonb, '2026-11-01T00:00:00Z'),
       ('t:stranger-only', 'topic', 'Stranger Only', '{}'::jsonb, '2026-11-01T00:00:00Z'),
       ('t:removed-only', 'topic', 'Removed Only', '{}'::jsonb, '2026-11-01T00:00:00Z'),
       ('t:edge-only', 'topic', 'Edge Only', '{}'::jsonb, '2026-11-01T00:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:created-recent', 'alpha phrase', 'word_ci'),
       ('t:article-recent', 'beta phrase', 'word_ci'),
       ('t:crowd-recent', 'gamma phrase', 'word_ci'),
       ('t:dormant-recent', 'dormant phrase', 'word_ci'),
       ('t:stranger-only', 'stranger phrase', 'word_ci'),
       ('t:removed-only', 'removed phrase', 'word_ci'),
       ('t:edge-only', 'edge phrase', 'word_ci')`,
  );
  await db.query(
    `insert into x_accounts (handle, name, origin, status) values
       ('crowd_u', 'Crowd User', 'seed', 'active'),
       ('dormant_u', 'Dormant User', 'auto', 'dormant'),
       ('removed_u', 'Removed User', 'auto', 'removed')`,
  );

  // Crowd active X post ingested Dec 9 (most recent).
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, ingested_at, triage, x_handle)
     values ('i-crowd', 'x', 'https://x.com/crowd_u/status/1', 'Crowd on X', 'gamma phrase', '2026-12-09T10:00:00Z', '2026-12-09T10:00:00Z', 'in', 'crowd_u')`,
  );
  await db.query(`insert into item_mentions (item_id, entity_id, alias) values ('i-crowd', 't:crowd-recent', 'gamma phrase')`);

  // Non-X article ingested Dec 8.
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, ingested_at, triage)
     values ('i-art', 'rss-blog', 'https://blog.example.com/1', 'Article', 'beta phrase', '2026-12-08T10:00:00Z', '2026-12-08T10:00:00Z', 'in')`,
  );
  await db.query(`insert into item_mentions (item_id, entity_id, alias) values ('i-art', 't:article-recent', 'beta phrase')`);

  // Dormant crowd X post ingested Dec 6 -> counts as active.
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, ingested_at, triage, x_handle)
     values ('i-dormant', 'x', 'https://x.com/dormant_u/status/1', 'Dormant on X', 'dormant phrase', '2026-12-06T10:00:00Z', '2026-12-06T10:00:00Z', 'in', 'dormant_u')`,
  );
  await db.query(`insert into item_mentions (item_id, entity_id, alias) values ('i-dormant', 't:dormant-recent', 'dormant phrase')`);

  // Stranger (non-crowd x_handle) X post ingested Dec 10 -> must NOT make topic active.
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, ingested_at, triage, x_handle)
     values ('i-stranger', 'x', 'https://x.com/stranger_u/status/1', 'Stranger on X', 'stranger phrase', '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z', 'in', 'stranger_u')`,
  );
  await db.query(`insert into item_mentions (item_id, entity_id, alias) values ('i-stranger', 't:stranger-only', 'stranger phrase')`);

  // Removed crowd account X post ingested Dec 10 -> must NOT make topic active.
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, ingested_at, triage, x_handle)
     values ('i-removed', 'x', 'https://x.com/removed_u/status/1', 'Removed on X', 'removed phrase', '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z', 'in', 'removed_u')`,
  );
  await db.query(`insert into item_mentions (item_id, entity_id, alias) values ('i-removed', 't:removed-only', 'removed phrase')`);

  // Live about edge created Dec 10 -> about-edge criterion dropped, must NOT make topic active.
  await db.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, created_at)
     values ('claim', '1', 'about', 'entity', 't:edge-only', '2026-12-10T00:00:00Z')`,
  );

  const seen: string[] = [];
  const search: Searcher = async (query) => {
    seen.push(query);
    return { raw: [], cost_usd: null };
  };

  const res = await searchTopicsOnce(db, { search, now: () => nowMs, env: {} });
  assert.equal(res.topics, 4);

  const runs = (await db.query(`select handles from x_runs order by id asc`)).rows.map((r) => r.handles[0]);
  assert.deepEqual(runs, [
    'topic:t:crowd-recent',
    'topic:t:article-recent',
    'topic:t:dormant-recent',
    'topic:t:created-recent',
  ]);
}));

test('posts not matching a phrase are dropped', () => withSchema('x_topic_phrase_filter', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, meta, created_at) values
       ('t:etf', 'topic', 'SOL ETF', '{}'::jsonb, '2026-12-10T00:00:00Z'),
       ('cg:solana', 'asset', 'Solana', '{}'::jsonb, '2026-12-10T00:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:etf', 'SOL ETF', 'word_ci'),
       ('cg:solana', 'Solana', 'word_ci')`,
  );

  const search: Searcher = async () => ({
    raw: [
      rawRow({ id: '1', handle: 'alice', text: 'The SOL ETF approval changes everything for Solana.', createdAt: 'Fri Dec 11 11:00:00 +0000 2026', likeCount: 80, authorName: 'Alice' }),
      // Mentions Solana (another entity) but NOT the topic's own phrase -> must be dropped.
      rawRow({ id: '2', handle: 'bob', text: 'Solana validators are upgrading this week.', createdAt: 'Fri Dec 11 11:05:00 +0000 2026', likeCount: 95, authorName: 'Bob' }),
      // Reply and retweet containing the phrase -> must be dropped.
      rawRow({ id: '3', handle: 'carol', text: 'SOL ETF reply here', createdAt: 'Fri Dec 11 11:06:00 +0000 2026', isReply: true }),
      rawRow({ id: '4', handle: 'dave', text: 'RT SOL ETF news', createdAt: 'Fri Dec 11 11:07:00 +0000 2026', isRetweet: true }),
      // Quote containing the phrase -> kept.
      rawRow({ id: '5', handle: 'erin', text: 'Big flow into SOL ETF today', createdAt: 'Fri Dec 11 11:08:00 +0000 2026', isQuote: true, quotedUrl: 'https://x.com/other/status/9', likeCount: 42 }),
      // Unparseable row -> dropped.
      { id: 'bad-row' },
    ],
    cost_usd: null,
  });

  const res = await searchTopicsOnce(db, { search, now: () => nowMs, env: {} });
  assert.deepEqual(res, { topics: 1, stored: 2, dropped: 4, capped: false });

  const items = (await db.query(`select id, x_handle, likes, title, author_id, triage from items order by url`)).rows;
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    id: itemId('https://x.com/alice/status/1'),
    x_handle: 'alice',
    likes: 80,
    title: 'Alice on X',
    author_id: null,
    triage: 'in',
  });
  // Empty authorName falls back to handle.
  assert.deepEqual(items[1], {
    id: itemId('https://x.com/erin/status/5'),
    x_handle: 'erin',
    likes: 42,
    title: 'erin on X',
    author_id: null,
    triage: 'in',
  });

  // insertItem used the full alias matcher, so post 1 gets mentions for BOTH t:etf and cg:solana.
  const mentions = (await db.query(
    `select entity_id from item_mentions where item_id = $1 order by entity_id`,
    [itemId('https://x.com/alice/status/1')],
  )).rows.map((r) => r.entity_id);
  assert.deepEqual(mentions, ['cg:solana', 't:etf']);

  // Only kept authors were upserted into x_authors; nobody was added to x_accounts.
  const authors = (await db.query(`select handle from x_authors order by handle`)).rows.map((r) => r.handle);
  assert.deepEqual(authors, ['alice', 'erin']);
  const accounts = (await db.query(`select handle from x_accounts`)).rows;
  assert.deepEqual(accounts, []);
}));

test('@Foo and foo are one account and one item', () => withSchema('x_topic_dedupe_handle', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, meta, created_at) values
       ('p:foo', 'person', 'Foo Person', '{"follow": true, "x_handle": "foo"}'::jsonb, '2026-12-01T00:00:00Z'),
       ('t:one', 'topic', 'Topic One', '{}'::jsonb, '2026-12-11T00:00:00Z'),
       ('t:two', 'topic', 'Topic Two', '{}'::jsonb, '2026-12-10T00:00:00Z')`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin) values ('foo', 'Foo Person', 'p:foo', 'seed')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:one', 'phrase one', 'word_ci'),
       ('t:two', 'phrase two', 'word_ci')`,
  );

  let call = 0;
  const search: Searcher = async () => {
    call++;
    if (call === 1) {
      return {
        raw: [
          rawRow({
            id: '777',
            handle: '@Foo',
            text: 'Talking about phrase one and phrase two together.',
            createdAt: 'Fri Dec 11 10:00:00 +0000 2026',
            likeCount: 55,
            authorName: 'Foo One',
            authorFollowers: 3000,
          }),
        ],
        cost_usd: null,
      };
    }
    return {
      raw: [
        rawRow({
          id: '777',
          handle: 'foo',
          text: 'Talking about phrase one and phrase two together.',
          createdAt: 'Fri Dec 11 10:00:00 +0000 2026',
          likeCount: 60,
          authorName: 'Foo Latest',
          authorFollowers: 3200,
        }),
      ],
      cost_usd: null,
    };
  };

  const res = await searchTopicsOnce(db, { search, now: () => nowMs, env: {} });
  // Stored counts the item once even though both topics returned it.
  assert.deepEqual(res, { topics: 2, stored: 1, dropped: 0, capped: false });

  const items = (await db.query(`select id, url, x_handle, author_id, likes from items`)).rows;
  assert.deepEqual(items, [
    {
      id: itemId('https://x.com/foo/status/777'),
      url: 'https://x.com/foo/status/777',
      x_handle: 'foo',
      author_id: 'p:foo',
      likes: 55,
    },
  ]);

  // Duplicate item still upserted the author row, keeping a single normalized row.
  const authors = (await db.query(`select handle, name, followers from x_authors`)).rows;
  assert.deepEqual(authors, [{ handle: 'foo', name: 'Foo Latest', followers: 3200 }]);
}));

test('runs once per UTC day and writes a pass=topic row even with no topics', () => withSchema('x_topic_once_per_day', async (db) => {
  await seedXSource(db);
  const day1 = Date.parse('2026-12-11T08:00:00Z');

  let calls = 0;
  const search: Searcher = async () => {
    calls++;
    return { raw: [], cost_usd: null };
  };

  const r1 = await searchTopicsOnce(db, { search, now: () => day1, env: {} });
  assert.deepEqual(r1, { topics: 0, stored: 0, dropped: 0, capped: false });
  assert.equal(calls, 0);

  const runsAfterDay1 = (await db.query(`select handles, items, cost_usd::float8 as cost_usd, error, pass from x_runs`)).rows;
  assert.deepEqual(runsAfterDay1, [
    { handles: [], items: 0, cost_usd: 0, error: null, pass: 'topic' },
  ]);

  // Add a live topic later the same UTC day -> second call is a no-op.
  await db.query(`insert into entities (id, type, name, created_at) values ('t:late', 'topic', 'Late', '2026-12-11T09:00:00Z')`);
  await db.query(`insert into entity_aliases (entity_id, alias, mode) values ('t:late', 'late trend', 'word_ci')`);

  const r2 = await searchTopicsOnce(db, { search, now: () => Date.parse('2026-12-11T23:59:59Z'), env: {} });
  assert.deepEqual(r2, { topics: 0, stored: 0, dropped: 0, capped: false });
  assert.equal(calls, 0);

  // Next UTC day -> runs for the live topic.
  const r3 = await searchTopicsOnce(db, { search, now: () => Date.parse('2026-12-12T00:00:00Z'), env: {} });
  assert.deepEqual(r3, { topics: 1, stored: 0, dropped: 0, capped: false });
  assert.equal(calls, 1);
}));

test('stops when the daily item cap is used', () => withSchema('x_topic_daily_cap', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, created_at) values
       ('t:first', 'topic', 'First', '2026-12-11T10:00:00Z'),
       ('t:second', 'topic', 'Second', '2026-12-11T09:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:first', 'first trend', 'word_ci'),
       ('t:second', 'second trend', 'word_ci')`,
  );

  // Cap = 100; 70 items already spent today across fresh pass -> 30 left.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ('2026-12-11T02:00:00Z', 'test-actor', array['ann'], '2026-12-11T00:00:00Z', 70, 0.0112, null, 'fresh')`,
  );

  const seenCalls: { query: string; maxItems: number }[] = [];
  const search: Searcher = async (query, maxItems) => {
    seenCalls.push({ query, maxItems });
    const rows = Array.from({ length: maxItems }, (_, i) =>
      rawRow({
        id: `cap-${i}`,
        handle: `u${i}`,
        text: `first trend post ${i}`,
        createdAt: 'Fri Dec 11 11:00:00 +0000 2026',
      }),
    );
    return { raw: rows, cost_usd: null };
  };

  const res = await searchTopicsOnce(db, {
    search,
    now: () => nowMs,
    env: { FIBER_X_DAILY_MAX: '100', FIBER_X_TOPIC_MAX: '50' },
  });

  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].maxItems, 30);
  assert.ok(seenCalls[0].query.includes('"first trend"'));
  assert.deepEqual(res, { topics: 1, stored: 30, dropped: 0, capped: true });
}));

test('errored search records x_runs error, charges maxItems on timeout, and moves to next topic', () => withSchema('x_topic_errors', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, created_at) values
       ('t:timeout', 'topic', 'Timeout Topic', '2026-12-11T10:00:00Z'),
       ('t:http-err', 'topic', 'HTTP Error Topic', '2026-12-11T09:00:00Z'),
       ('t:ok', 'topic', 'OK Topic', '2026-12-11T08:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:timeout', 'timeout phrase', 'word_ci'),
       ('t:http-err', 'http phrase', 'word_ci'),
       ('t:ok', 'ok phrase', 'word_ci')`,
  );

  const seenMax: number[] = [];
  let call = 0;
  const search: Searcher = async (_query, maxItems) => {
    seenMax.push(maxItems);
    call++;
    if (call === 1) {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    if (call === 2) {
      throw new Error('Apify HTTP 500: upstream failure');
    }
    return {
      raw: [
        rawRow({
          id: 'ok-1',
          handle: 'okuser',
          text: 'this has the ok phrase in it',
          createdAt: 'Fri Dec 11 11:30:00 +0000 2026',
        }),
      ],
      cost_usd: null,
    };
  };

  // Daily cap = 200 -> topic share = floor(200 * 0.3) = 60, topic max = 50 -> timeout charges 50, http error charges 0, ok topic gets remaining 10.
  const res = await searchTopicsOnce(db, {
    search,
    now: () => nowMs,
    env: { FIBER_X_DAILY_MAX: '200', FIBER_X_TOPIC_MAX: '50' },
  });

  assert.deepEqual(seenMax, [50, 10, 10]);
  assert.equal(res.stored, 1);
  assert.equal(res.capped, false);

  const runs = (await db.query(
    `select handles, items, cost_usd::float8 as cost_usd, error, pass from x_runs order by id asc`,
  )).rows;
  assert.deepEqual(runs, [
    {
      handles: ['topic:t:timeout'],
      items: 50,
      cost_usd: 0.008,
      error: 'The operation was aborted due to timeout',
      pass: 'topic',
    },
    {
      handles: ['topic:t:http-err'],
      items: 0,
      cost_usd: 0,
      error: 'Apify HTTP 500: upstream failure',
      pass: 'topic',
    },
    {
      handles: ['topic:t:ok'],
      items: 1,
      cost_usd: 0.00016,
      error: null,
      pass: 'topic',
    },
  ]);
}));

test('writes a 0-item topic run when daily budget is already used up at start', () => withSchema('x_topic_budget_exhausted_start', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(`insert into entities (id, type, name, created_at) values ('t:live', 'topic', 'Live', '2026-12-11T10:00:00Z')`);
  await db.query(`insert into entity_aliases (entity_id, alias, mode) values ('t:live', 'live trend', 'word_ci')`);
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass)
     values ('2026-12-11T02:00:00Z', 'test-actor', array['ann'], '2026-12-11T00:00:00Z', 100, 0.016, null, 'fresh')`,
  );

  let calls = 0;
  const search: Searcher = async () => {
    calls++;
    return { raw: [], cost_usd: null };
  };

  const res = await searchTopicsOnce(db, {
    search,
    now: () => nowMs,
    env: { FIBER_X_DAILY_MAX: '100' },
  });
  assert.deepEqual(res, { topics: 0, stored: 0, dropped: 0, capped: true });
  assert.equal(calls, 0);
  assert.equal(await topicPassRanToday(db, nowMs), true);

  const topicRuns = (
    await db.query(`select handles, items, cost_usd::float8 as cost_usd, error, pass from x_runs where pass = 'topic'`)
  ).rows;
  assert.deepEqual(topicRuns, [{ handles: [], items: 0, cost_usd: 0, error: null, pass: 'topic' }]);
}));

test('writes a 0-item topic run when every active topic has no usable phrases', () => withSchema('x_topic_all_skipped', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(`insert into entities (id, type, name, created_at) values ('t:empty', 'topic', 'Empty Phrases', '2026-12-11T10:00:00Z')`);
  await db.query(`insert into entity_aliases (entity_id, alias, mode) values ('t:empty', '""', 'word_ci')`);

  let calls = 0;
  const search: Searcher = async () => {
    calls++;
    return { raw: [], cost_usd: null };
  };

  const res = await searchTopicsOnce(db, { search, now: () => nowMs, env: {} });
  assert.deepEqual(res, { topics: 0, stored: 0, dropped: 0, capped: false });
  assert.equal(calls, 0);
  assert.equal(await topicPassRanToday(db, nowMs), true);

  const topicRuns = (
    await db.query(`select handles, items, cost_usd::float8 as cost_usd, error, pass from x_runs where pass = 'topic'`)
  ).rows;
  assert.deepEqual(topicRuns, [{ handles: [], items: 0, cost_usd: 0, error: null, pass: 'topic' }]);
}));

test('topic pass never exceeds floor(dailyItems * 0.3) items in a UTC day', () => withSchema('x_topic_share_cap', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, created_at) values
       ('t:one', 'topic', 'One', '2026-12-11T10:00:00Z'),
       ('t:two', 'topic', 'Two', '2026-12-11T09:00:00Z'),
       ('t:three', 'topic', 'Three', '2026-12-11T08:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:one', 'one trend', 'word_ci'),
       ('t:two', 'two trend', 'word_ci'),
       ('t:three', 'three trend', 'word_ci')`,
  );

  // dailyItems = 250 -> floor(250 * 0.3) = 75 topic items max, even though 0 fresh items were spent today.
  const seenMax: number[] = [];
  let seq = 0;
  const search: Searcher = async (query, maxItems) => {
    seenMax.push(maxItems);
    const phrase = query.includes('one trend') ? 'one trend' : query.includes('two trend') ? 'two trend' : 'three trend';
    const rows = Array.from({ length: maxItems }, () => {
      seq++;
      return rawRow({
        id: `share-${seq}`,
        handle: `author${seq}`,
        text: `${phrase} post ${seq}`,
        createdAt: 'Fri Dec 11 11:00:00 +0000 2026',
      });
    });
    return { raw: rows, cost_usd: null };
  };

  const res = await searchTopicsOnce(db, {
    search,
    now: () => nowMs,
    env: { FIBER_X_DAILY_MAX: '250', FIBER_X_TOPIC_MAX: '50' },
  });

  assert.deepEqual(seenMax, [50, 25]);
  assert.deepEqual(res, { topics: 2, stored: 75, dropped: 0, capped: true });
}));

test('topic pass stops (capped) when the monthly cap is reached', () => withSchema('x_topic_monthly_cap', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(
    `insert into entities (id, type, name, created_at) values
       ('t:first', 'topic', 'First', '2026-12-11T10:00:00Z'),
       ('t:second', 'topic', 'Second', '2026-12-11T09:00:00Z')`,
  );
  await db.query(
    `insert into entity_aliases (entity_id, alias, mode) values
       ('t:first', 'first monthly', 'word_ci'),
       ('t:second', 'second monthly', 'word_ci')`,
  );

  // Earlier in December spent 80 items (not today); monthly cap = 100 -> 20 left for topic pass.
  await db.query(
    `insert into x_runs (started_at, actor, handles, since, items, cost_usd, error, pass) values
       ('2026-11-30T23:59:00Z', 'test-actor', array['ann'], '2026-11-30T00:00:00Z', 500, 0.08, null, 'fresh'),
       ('2026-12-05T12:00:00Z', 'test-actor', array['ann'], '2026-12-05T00:00:00Z', 80, 0.0128, null, 'fresh')`,
  );

  const seenMax: number[] = [];
  const search: Searcher = async (_query, maxItems) => {
    seenMax.push(maxItems);
    const rows = Array.from({ length: maxItems }, (_, i) =>
      rawRow({
        id: `m-${i}`,
        handle: `mu${i}`,
        text: `first monthly post ${i}`,
        createdAt: 'Fri Dec 11 11:00:00 +0000 2026',
      }),
    );
    return { raw: rows, cost_usd: null };
  };

  const r1 = await searchTopicsOnce(db, {
    search,
    now: () => nowMs,
    env: { FIBER_X_DAILY_MAX: '1000', FIBER_X_MONTHLY_MAX: '100', FIBER_X_TOPIC_MAX: '50' },
  });
  assert.deepEqual(seenMax, [20]);
  assert.deepEqual(r1, { topics: 1, stored: 20, dropped: 0, capped: true });

  // Next UTC day in the same month: 100/100 monthly cap already spent -> 0 calls, capped=true.
  const day2Ms = Date.parse('2026-12-12T12:00:00Z');
  let day2Calls = 0;
  const r2 = await searchTopicsOnce(db, {
    search: async () => {
      day2Calls++;
      return { raw: [], cost_usd: null };
    },
    now: () => day2Ms,
    env: { FIBER_X_DAILY_MAX: '1000', FIBER_X_MONTHLY_MAX: '100', FIBER_X_TOPIC_MAX: '50' },
  });
  assert.equal(day2Calls, 0);
  assert.deepEqual(r2, { topics: 0, stored: 0, dropped: 0, capped: true });
  assert.equal(await topicPassRanToday(db, day2Ms), true);
}));

test('topic search drops removed, automated, low-follower, young, and null-metadata authors', () => withSchema('x_topic_account_filter', async (db) => {
  await seedXSource(db);
  const nowMs = Date.parse('2026-12-11T12:00:00Z');

  await db.query(`insert into entities (id, type, name, created_at) values ('t:ai', 'topic', 'AI', '2026-12-10T00:00:00Z')`);
  await db.query(`insert into entity_aliases (entity_id, alias, mode) values ('t:ai', 'agentic ai', 'word_ci')`);
  await db.query(`insert into x_accounts (handle, name, origin, status) values ('banned_user', 'Banned', 'auto', 'removed')`);

  const search: Searcher = async () => ({
    raw: [
      rawRow({ id: '1', handle: '@Banned_User', text: 'agentic ai boom', createdAt: 'Fri Dec 11 11:00:00 +0000 2026' }),
      rawRow({ id: '2', handle: 'bot_user', text: 'agentic ai bot', createdAt: 'Fri Dec 11 11:01:00 +0000 2026', authorAutomated: true }),
      rawRow({ id: '3', handle: 'small_user', text: 'agentic ai small', createdAt: 'Fri Dec 11 11:02:00 +0000 2026', authorFollowers: 500 }),
      rawRow({ id: '4', handle: 'young_user', text: 'agentic ai young', createdAt: 'Fri Dec 11 11:03:00 +0000 2026', authorCreatedAt: '2026-11-11T12:00:00Z' }),
      rawRow({ id: '5', handle: 'null_foll', text: 'agentic ai null followers', createdAt: 'Fri Dec 11 11:04:00 +0000 2026', authorFollowers: null }),
      rawRow({ id: '6', handle: 'null_age', text: 'agentic ai null age', createdAt: 'Fri Dec 11 11:05:00 +0000 2026', authorCreatedAt: null }),
      rawRow({ id: '7', handle: 'good_user', text: 'agentic ai insight', createdAt: 'Fri Dec 11 11:06:00 +0000 2026', authorName: 'Good Author', authorFollowers: 1000, authorCreatedAt: '2026-09-12T12:00:00Z' }),
    ],
    cost_usd: null,
  });

  const res = await searchTopicsOnce(db, { search, now: () => nowMs, env: {} });
  assert.deepEqual(res, { topics: 1, stored: 1, dropped: 6, capped: false });

  const items = (await db.query(`select x_handle from items order by x_handle`)).rows.map((r) => r.x_handle);
  assert.deepEqual(items, ['good_user']);

  const authors = (await db.query(`select handle from x_authors order by handle`)).rows.map((r) => r.handle);
  assert.deepEqual(authors, ['good_user']);
}));
