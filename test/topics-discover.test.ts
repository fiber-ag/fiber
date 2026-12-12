import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import type { ClaudeRequest, RunClaude } from '../src/llm.ts';
import { computeMoves } from '../src/moves.ts';
import { seed } from '../src/registry.ts';
import { discoverOnce, loadDiscoveryInput, TOPICS_PROMPT } from '../src/topics/discover.ts';
import { buildXEpisodes } from '../src/x/episodes.ts';
import { meta, withSchema } from './schema.ts';

const DAY = 86_400_000;
const NOW = new Date('2026-12-12T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

const DEFAULT_HANDLES: Record<string, string> = {
  'p:alice': 'alicechen',
  'p:bob': 'bobray',
  'p:outsider': 'outsider',
  'p:unmarked': 'unmarked',
};

async function seedBase(db: Db) {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
    insert into entities (id, type, name, meta) values
      ('p:alice', 'person', 'Alice Chen', '{"follow": true, "x_handle": "AliceChen"}'::jsonb),
      ('p:bob', 'person', 'Bob Ray', '{"follow": true, "x_handle": "@bobray"}'::jsonb),
      ('cg:bitcoin', 'asset', 'Bitcoin', '{"coingecko_id": "bitcoin"}'::jsonb),
      ('t:rates', 'topic', 'Interest rates', '{"market": "rates"}'::jsonb);
    insert into x_accounts (handle, name, entity_id, origin) values
      ('alicechen', 'Alice Chen', 'p:alice', 'seed'),
      ('bobray', 'Bob Ray', 'p:bob', 'seed');
    insert into entity_aliases (entity_id, alias, mode) values
      ('cg:bitcoin', 'Bitcoin', 'word_ci'),
      ('t:rates', 'rate cut', 'word_ci');
  `);
}

async function addPost(
  db: Db,
  o: {
    id: string;
    authorId?: string | null;
    handle?: string;
    body: string;
    daysAgo: number;
    triage?: 'in' | 'out';
    likes?: number | null;
  },
) {
  const handle =
    o.handle ?? (o.authorId ? (DEFAULT_HANDLES[o.authorId] ?? o.authorId.replace(/^p:/, '')) : null);
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle, likes)
     values ($1, 'x', $2, 'Author on X', $3, $4, $5, $6, $7, $8)`,
    [
      o.id,
      `https://x.com/${handle ?? 'u'}/status/${o.id}`,
      o.body,
      daysAgo(o.daysAgo),
      o.triage ?? 'out',
      o.authorId ?? null,
      handle,
      o.likes ?? null,
    ],
  );
}

// Adds unrelated recent posts so a 2-post topic stays under the 15% flood guard (2/20 = 10%).
async function addFillerPosts(db: Db, count = 18) {
  for (let i = 1; i <= count; i++) {
    await addPost(db, {
      id: `filler-${i}`,
      authorId: i % 2 === 0 ? 'p:alice' : 'p:bob',
      body: `Unrelated daily market note number ${i} about lunch and weather.`,
      daysAgo: 1 + (i % 5),
      triage: 'out',
    });
  }
}

test('a discovered topic is created with its phrases, targets and evidence', () =>
  withSchema('topics_discover_create', async (db) => {
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 2,
      triage: 'in',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'BOJ hike signals point to more yen carry trade unwinding this week.',
      daysAgo: 1,
      triage: 'out',
    });
    await addFillerPosts(db);

    const seen: ClaudeRequest[] = [];
    const run: RunClaude = async (req) => {
      seen.push(req);
      return {
        output: {
          topics: [
            {
              name: 'Yen carry trade',
              phrases: ['yen carry trade', 'carry trade unwinding'],
              posts: [1, 2],
              targets: ['coin:bitcoin', 'coin:made-up', 'rates'],
            },
          ],
        },
        meta: meta(0.02),
      };
    };

    const res = await discoverOnce(db, { run, now: NOW });
    assert.equal(res.proposed, 1);
    assert.deepEqual(res.created, ['t:yen-carry-trade']);
    assert.deepEqual(res.refused, []);
    assert.equal(res.reread, 1);
    assert.equal(res.cost_usd, 0.02);

    assert.equal(seen.length, 1);
    assert.match(seen[0].user, /Interest rates/);
    assert.match(seen[0].user, /coin:bitcoin/);
    assert.match(seen[0].user, /@alicechen:/);
    assert.match(seen[0].user, /@bobray:/);

    const calls = (
      await db.query(
        `select id::text, step, prompt_version, subject_kind, subject_id, error
         from llm_calls where step = 'topics'`,
      )
    ).rows;
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      id: calls[0].id,
      step: 'topics',
      prompt_version: TOPICS_PROMPT,
      subject_kind: 'entity',
      subject_id: 'topics',
      error: null,
    });

    const entity = (
      await db.query(`select id, type, name, meta from entities where id = 't:yen-carry-trade'`)
    ).rows[0];
    assert.ok(entity, 'discovered topic entity exists');
    assert.equal(entity.type, 'topic');
    assert.equal(entity.name, 'Yen carry trade');
    assert.equal(entity.meta.market, 'yen-carry-trade');
    assert.equal(entity.meta.status, 'live');
    assert.deepEqual(entity.meta.targets, ['coin:bitcoin', 'rates']);
    assert.equal(entity.meta.discovered.at, NOW.toISOString());
    assert.equal(entity.meta.discovered.call_id, calls[0].id);
    assert.equal(entity.meta.discovered.authors.length, 2);
    assert.deepEqual([...entity.meta.discovered.authors].sort(), ['p:alice', 'p:bob']);
    assert.deepEqual([...entity.meta.discovered.posts].sort(), ['x-alice-1', 'x-bob-1']);

    const aliases = (
      await db.query(
        `select alias, mode from entity_aliases where entity_id = 't:yen-carry-trade' order by alias`,
      )
    ).rows;
    assert.deepEqual(aliases, [
      { alias: 'carry trade unwinding', mode: 'word_ci' },
      { alias: 'yen carry trade', mode: 'word_ci' },
    ]);
  }));

test('dropped posts that match are re-read', () =>
  withSchema('topics_discover_reread', async (db) => {
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'yen carry trade unwinding hits funding',
      daysAgo: 2,
      triage: 'in',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'yen carry trade unwinding again',
      daysAgo: 1,
      triage: 'in',
    });
    await addFillerPosts(db);
    await addPost(db, {
      id: 'x-60d',
      authorId: 'p:alice',
      body: 'Early signs of yen carry trade stress showed up in August.',
      daysAgo: 60,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-60d-miss',
      authorId: 'p:bob',
      body: 'Just a regular day with no macro talk.',
      daysAgo: 60,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-100d',
      authorId: 'p:alice',
      body: 'Old thread mentioning the yen carry trade over three months ago.',
      daysAgo: 100,
      triage: 'out',
    });

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Yen carry trade',
            phrases: ['yen carry trade', 'carry trade unwinding'],
            posts: [1, 2],
            targets: ['rates'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:yen-carry-trade']);
    assert.equal(res.reread, 1);

    const triages = Object.fromEntries(
      (
        await db.query(`select id, triage from items where id in ('x-60d', 'x-60d-miss', 'x-100d')`)
      ).rows.map((r) => [r.id, r.triage]),
    );
    assert.deepEqual(triages, {
      'x-60d': 'in',
      'x-60d-miss': 'out',
      'x-100d': 'out',
    });

    const mentions = (
      await db.query(
        `select item_id, entity_id, alias from item_mentions where entity_id = 't:yen-carry-trade' order by item_id`,
      )
    ).rows;
    assert.deepEqual(mentions, [
      { item_id: 'x-60d', entity_id: 't:yen-carry-trade', alias: 'yen carry trade' },
      { item_id: 'x-alice-1', entity_id: 't:yen-carry-trade', alias: 'yen carry trade' },
      { item_id: 'x-bob-1', entity_id: 't:yen-carry-trade', alias: 'yen carry trade' },
    ]);
  }));

test('a re-read post that already has an episode is not built twice', () =>
  withSchema('topics_discover_episode_once', async (db) => {
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'yen carry trade unwinding hits funding',
      daysAgo: 2,
      triage: 'in',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'yen carry trade unwinding again',
      daysAgo: 1,
      triage: 'in',
    });
    await addFillerPosts(db);
    // Mark recent trigger posts as already having episodes so buildXEpisodes only considers the re-read post.
    await buildXEpisodes(db);

    await addPost(db, {
      id: 'x-already-argued',
      authorId: 'p:alice',
      body: 'Old post mentioning yen carry trade that already had an episode.',
      daysAgo: 30,
      triage: 'out',
    });
    const ep = (
      await db.query(
        `insert into episodes (source_id, kind, url, title, published_at)
         values ('x', 'article', 'https://x.com/u/status/x-already-argued', 'Alice Chen on X', $1)
         returning id`,
        [daysAgo(30)],
      )
    ).rows[0];
    await db.query(
      `insert into episode_items (episode_id, item_id) values ($1, 'x-already-argued')`,
      [ep.id],
    );

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Yen carry trade',
            phrases: ['yen carry trade', 'carry trade unwinding'],
            posts: [1, 2],
            targets: ['rates'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:yen-carry-trade']);
    assert.equal(res.reread, 1);

    const item = (await db.query(`select triage from items where id = 'x-already-argued'`)).rows[0];
    assert.equal(item.triage, 'in');
    const mentionCount = (
      await db.query(
        `select count(*)::int as n from item_mentions where item_id = 'x-already-argued' and entity_id = 't:yen-carry-trade'`,
      )
    ).rows[0].n;
    assert.equal(mentionCount, 1);

    const built = await buildXEpisodes(db);
    assert.deepEqual(built, { episodes: 0, spans: 0 });
  }));

test('posts by people not followed are not input', () =>
  withSchema('topics_discover_followed_only', async (db) => {
    await seedBase(db);
    await db.query(`
      insert into entities (id, type, name, meta) values
        ('p:outsider', 'person', 'Outsider One', '{"follow": false, "x_handle": "outsider"}'::jsonb),
        ('p:unmarked', 'person', 'Unmarked Person', '{"x_handle": "unmarked"}'::jsonb);
    `);
    await addPost(db, {
      id: 'x-followed',
      authorId: 'p:alice',
      body: 'Line one\nline two about followed commentary ' + 'a'.repeat(300),
      daysAgo: 2,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-followed-bob',
      authorId: 'p:bob',
      body: 'Second followed commentary from Bob.',
      daysAgo: 1,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-outsider',
      authorId: 'p:outsider',
      body: 'Secret outsider post that must never enter discovery',
      daysAgo: 1,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-unmarked',
      authorId: 'p:unmarked',
      body: 'Unmarked author post that must also stay out',
      daysAgo: 1,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-too-old',
      authorId: 'p:bob',
      body: 'Post from 10 days ago outside the 7-day input window',
      daysAgo: 10,
      triage: 'out',
    });

    let recordedMessage = '';
    const run: RunClaude = async (req) => {
      recordedMessage = req.user;
      return { output: { topics: [] }, meta: meta(0.005) };
    };

    const input = await loadDiscoveryInput(db, NOW);
    assert.equal(input.posts.length, 2);
    assert.equal(input.posts[0].item_id, 'x-followed');
    assert.equal(input.posts[0].n, 1);
    assert.equal(input.posts[1].item_id, 'x-followed-bob');
    assert.equal(input.posts[1].n, 2);
    assert.ok(!input.posts[0].text.includes('\n'), 'newlines are collapsed');
    assert.ok(input.posts[0].text.length <= 280, 'post text is cut to 280 chars');

    await discoverOnce(db, { run, now: NOW });
    assert.ok(recordedMessage.includes('[1] @alicechen: Line one line two'));
    assert.ok(recordedMessage.includes('[2] @bobray: Second followed commentary from Bob.'));
    assert.ok(!recordedMessage.includes('Secret outsider post'));
    assert.ok(!recordedMessage.includes('@outsider'));
    assert.ok(!recordedMessage.includes('Unmarked author post'));
    assert.ok(!recordedMessage.includes('outside the 7-day input window'));
  }));

test('no posts, no call', () =>
  withSchema('topics_discover_empty', async (db) => {
    await seedBase(db);
    // Only an old post outside the 7-day window exists.
    await addPost(db, {
      id: 'x-old',
      authorId: 'p:alice',
      body: 'Old post from two weeks ago',
      daysAgo: 14,
      triage: 'out',
    });

    let called = false;
    const run: RunClaude = async () => {
      called = true;
      return { output: { topics: [] }, meta: meta(0.01) };
    };

    const res = await discoverOnce(db, { run, now: NOW });
    assert.equal(called, false);
    assert.deepEqual(res, { proposed: 0, created: [], refused: [], reread: 0, cost_usd: 0 });
    const callCount = (await db.query(`select count(*)::int as n from llm_calls where step = 'topics'`)).rows[0].n;
    assert.equal(callCount, 0);
  }));

test('seed keeps discovered topics', () =>
  withSchema('topics_discover_seed_keeps', async (db) => {
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is spreading.',
      daysAgo: 2,
      triage: 'in',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'More yen carry trade unwinding pressure overnight.',
      daysAgo: 1,
      triage: 'out',
    });
    await addFillerPosts(db);

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Yen carry trade',
            phrases: ['yen carry trade', 'carry trade unwinding'],
            posts: [1, 2],
            targets: ['coin:bitcoin'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:yen-carry-trade']);

    const realFetch = globalThis.fetch;
    const prevKey = process.env.COINGECKO_API_KEY;
    process.env.COINGECKO_API_KEY ??= 'test';
    globalThis.fetch = (async () =>
      new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      await seed(db);
    } finally {
      globalThis.fetch = realFetch;
      if (prevKey === undefined) delete process.env.COINGECKO_API_KEY;
      else process.env.COINGECKO_API_KEY = prevKey;
    }

    const entity = (
      await db.query(`select id, type, name, meta from entities where id = 't:yen-carry-trade'`)
    ).rows[0];
    assert.ok(entity, 'discovered topic survives seed');
    assert.equal(entity.meta.status, 'live');
    assert.deepEqual(entity.meta.targets, ['coin:bitcoin']);

    const aliases = (
      await db.query(`select alias, mode from entity_aliases where entity_id = 't:yen-carry-trade' order by alias`)
    ).rows;
    assert.deepEqual(aliases, [
      { alias: 'carry trade unwinding', mode: 'word_ci' },
      { alias: 'yen carry trade', mode: 'word_ci' },
    ]);
  }));

test('retracted topics and their retracted_phrases are blocked from discovery', () =>
  withSchema('topics_discover_retracted', async (db) => {
    await seedBase(db);
    await db.query(`
      insert into entities (id, type, name, meta) values
        ('t:yen-carry-trade', 'topic', 'Yen carry trade',
         '{"market": "yen-carry-trade", "status": "retracted", "retracted_phrases": ["yen carry trade", "carry trade unwinding"]}'::jsonb);
    `);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'yen carry trade unwinding and boj pivot',
      daysAgo: 2,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'yen carry trade unwinding and boj pivot',
      daysAgo: 1,
      triage: 'out',
    });
    await addFillerPosts(db);

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Yen carry trade',
            phrases: ['yen carry trade', 'boj pivot'],
            posts: [1, 2],
            targets: ['rates'],
          },
          {
            name: 'BOJ funding shift',
            phrases: ['yen carry trade', 'boj pivot'],
            posts: [1, 2],
            targets: ['rates'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.equal(res.proposed, 2);
    assert.deepEqual(res.created, []);
    assert.equal(res.refused.length, 2);
    assert.match(res.refused[0].reason, /retracted/i);
    assert.match(res.refused[1].reason, /fewer than 2/i);
  }));

test('discovery input caps post lines at 300,000 chars, keeping the most recent posts and logging truncation', () =>
  withSchema('topics_discover_truncate', async (db) => {
    await seedBase(db);
    const total = 1200;
    const ids: string[] = [];
    const urls: string[] = [];
    const bodies: string[] = [];
    const times: Date[] = [];
    const authors: string[] = [];
    const handles: string[] = [];
    const pad = 'a'.repeat(260);
    for (let i = 1; i <= total; i++) {
      const id = `p-${String(i).padStart(4, '0')}`;
      ids.push(id);
      urls.push(`https://x.com/u/status/${id}`);
      bodies.push(`post ${id} ${pad}`);
      // Strictly increasing timestamps within the last 5 days so p-0001 is oldest and p-1200 is newest.
      times.push(new Date(NOW.getTime() - (total - i) * 60_000));
      authors.push(i % 2 === 0 ? 'p:alice' : 'p:bob');
      handles.push(i % 2 === 0 ? 'alicechen' : 'bobray');
    }
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle)
       select id, 'x', url, 'Author on X', body, ts, 'out', author, handle
       from unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[], $5::text[], $6::text[]) as u(id, url, body, ts, author, handle)`,
      [ids, urls, bodies, times, authors, handles],
    );

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (line: string) => logs.push(line);
    let input: Awaited<ReturnType<typeof loadDiscoveryInput>>;
    try {
      input = await loadDiscoveryInput(db, NOW);
    } finally {
      console.log = origLog;
    }
    assert.ok(input.posts.length < total, `expected truncation below ${total}, got ${input.posts.length}`);
    assert.ok(input.posts.length > 900, `expected >900 kept posts, got ${input.posts.length}`);
    assert.equal(input.posts[0].n, 1, 'posts are numbered starting at 1 after truncation');
    assert.equal(input.posts.at(-1)!.n, input.posts.length);
    assert.equal(input.posts.at(-1)!.item_id, 'p-1200', 'most recent post is kept');
    assert.equal(
      input.posts.some((p) => p.item_id === 'p-0001'),
      false,
      'oldest post is dropped',
    );

    const rendered = input.posts
      .map((p) => `[${p.n}] @${input.handles.get(p.author_id)}: ${p.text}`)
      .join('\n');
    assert.ok(rendered.length <= 300_000, `rendered post lines ${rendered.length} exceeds 300,000`);
    const leftOut = total - input.posts.length;
    assert.ok(
      logs.includes(`topics: input ${input.posts.length} posts, ${leftOut} left out by the cap`),
      `expected cap log, got: ${JSON.stringify(logs)}`,
    );
  }));

test('a proposal with 10 phrases gets at most 6 aliases', () =>
  withSchema('topics_discover_cap_phrases', async (db) => {
    await seedBase(db);
    const phrases = [
      'alpha signal',
      'beta flow',
      'gamma squeeze',
      'delta hedge',
      'epsilon shift',
      'zeta unwind',
      'eta breakout',
      'theta decay',
      'iota bid',
      'kappa spread',
    ];
    const body = `Watching ${phrases.join(', ')} closely this week.`;
    await addPost(db, { id: 'x-alice-1', authorId: 'p:alice', body, daysAgo: 2, triage: 'out' });
    await addPost(db, { id: 'x-bob-1', authorId: 'p:bob', body, daysAgo: 1, triage: 'out' });
    await addFillerPosts(db);

    const run: RunClaude = async () => ({
      output: {
        topics: [{ name: 'Greek vol regime', phrases, posts: [1, 2], targets: ['rates'] }],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:greek-vol-regime']);

    const aliases = (
      await db.query(`select alias from entity_aliases where entity_id = 't:greek-vol-regime' order by alias`)
    ).rows.map((r) => r.alias);
    assert.equal(aliases.length, 6);
    assert.deepEqual(aliases, [...phrases.slice(0, 6)].sort());
  }));

test('a concurrent id collision refuses that topic with id taken without aborting the run', () =>
  withSchema('topics_discover_id_collision', async (db) => {
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'Both yen carry trade unwinding and stablecoin bill markup are moving markets.',
      daysAgo: 2,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'Watching yen carry trade unwinding alongside stablecoin bill markup in Senate.',
      daysAgo: 1,
      triage: 'out',
    });
    await addFillerPosts(db);

    const run: RunClaude = async () => {
      // Simulate another process creating t:yen-carry-trade after loadDiscoveryInput and before store.
      await db.query(
        `insert into entities (id, type, name, meta) values ('t:yen-carry-trade', 'topic', 'Concurrent topic', '{}'::jsonb)`,
      );
      return {
        output: {
          topics: [
            {
              name: 'Yen carry trade',
              phrases: ['yen carry trade', 'carry trade unwinding'],
              posts: [1, 2],
              targets: ['rates'],
            },
            {
              name: 'Stablecoin bill',
              phrases: ['stablecoin bill', 'bill markup'],
              posts: [1, 2],
              targets: ['coin:bitcoin'],
            },
          ],
        },
        meta: meta(0.01),
      };
    };

    const res = await discoverOnce(db, { run, now: NOW });
    assert.equal(res.proposed, 2);
    assert.deepEqual(res.created, ['t:stablecoin-bill']);
    assert.deepEqual(res.refused, [{ name: 'Yen carry trade', reason: 'id taken' }]);

    const existing = (
      await db.query(`select name from entities where id = 't:yen-carry-trade'`)
    ).rows[0];
    assert.equal(existing.name, 'Concurrent topic');

    const collidingAliases = (
      await db.query(`select count(*)::int as n from entity_aliases where entity_id = 't:yen-carry-trade'`)
    ).rows[0].n;
    assert.equal(collidingAliases, 0);

    const survivingAliases = (
      await db.query(`select alias from entity_aliases where entity_id = 't:stablecoin-bill' order by alias`)
    ).rows.map((r) => r.alias);
    assert.deepEqual(survivingAliases, ['bill markup', 'stablecoin bill']);

    const call = (
      await db.query(`select error, dropped from llm_calls where step = 'topics'`)
    ).rows[0];
    assert.equal(call.error, null);
    assert.deepEqual(call.dropped, ['Yen carry trade: id taken']);
  }));

test('a claim about a discovered topic gets moves on its targets', () =>
  withSchema('topics_discover_moves', async (db) => {
    await db.query(`
      insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2);
      insert into entities (id, type, name, meta) values
        ('t:yen-carry-trade', 'topic', 'Yen carry trade',
         '{"market":"yen-carry-trade","targets":["coin:bitcoin","rates"],"discovered":{"at":"2025-01-01T00:00:00Z","call_id":"1","authors":["p:alice","p:bob"],"posts":["x-1","x-2"]},"status":"live"}'::jsonb),
        ('t:dead-theme', 'topic', 'Dead theme',
         '{"market":"dead-theme","targets":["coin:bitcoin"],"discovered":{"at":"2025-01-01T00:00:00Z","call_id":"1","authors":["p:alice","p:bob"],"posts":["x-1","x-2"]},"status":"retracted"}'::jsonb);
      insert into episodes (id, source_id, kind, url, title, published_at) values
        (1, 'x', 'article', 'https://x.com/alice/status/1', 'Alice on X', '2025-01-02T10:00:00Z');
      insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values
        (1, 1, 0, 'yen carry trade unwinding', 0, 25, '2025-01-02T10:00:00Z');
      insert into claims (id, statement, certainty, first_said_at) values
        (1, 'live discovered', 'likely', '2025-01-02T10:00:00Z'),
        (2, 'retracted discovered', 'likely', '2025-01-02T10:00:00Z');
      insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
        ('claim', '1', 'about', 'entity', 't:yen-carry-trade'),
        ('claim', '2', 'about', 'entity', 't:dead-theme'),
        ('claim', '1', 'evidenced_by', 'span', '1'),
        ('claim', '2', 'evidenced_by', 'span', '1');
    `);

    const start = Date.parse('2025-01-02T10:00:00Z');
    const end = Date.parse('2025-01-02T11:00:00Z');
    const now = Date.parse('2025-01-02T11:15:00Z');
    const cached = async (key: string, payload: unknown, at = new Date()) => {
      await db.query(
        'insert into coingecko_cache (cache_key, payload, fetched_at) values ($1, $2, $3)',
        [key, JSON.stringify(payload), at],
      );
    };
    const recentFrom = now / 1000 - 86_400 + 600;
    for (const [coin, price] of [['bitcoin', 100], ['solana', 50], ['ethereum', 200]] as const) {
      const path = `/coins/${coin}/market_chart/range?vs_currency=usd&from=${recentFrom}&to=${now / 1000}`;
      await cached(path, { prices: [[start, price], [end, 110]] });
    }
    for (const [at, cap] of [[start, 1000], [end, 1200]] as const) {
      await cached(
        '/coins/categories:' + at,
        [{ id: 'solana-ecosystem', market_cap: cap, updated_at: new Date(at) }],
        new Date(at),
      );
    }
    await cached('/coins/categories:' + now, [], new Date(now));

    const result = await computeMoves(db, now);
    assert.deepEqual(result, { claims: 1, saved: 3 });

    const moves = (
      await db.query(
        `select c.statement, m.target, m."window", m.via
         from claim_moves m join claims c on c.id = m.claim_id
         order by m.target`,
      )
    ).rows;
    assert.deepEqual(moves, [
      { statement: 'live discovered', target: 'cat:solana-ecosystem', window: '1h', via: 'yen-carry-trade' },
      { statement: 'live discovered', target: 'coin:bitcoin', window: '1h', via: 'yen-carry-trade' },
      { statement: 'live discovered', target: 'coin:solana', window: '1h', via: 'yen-carry-trade' },
    ]);

    // Retracting a topic while prices load prevents claim_moves from being inserted.
    await db.query(`delete from claim_moves where claim_id = 1`);
    const retractingTopic = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('insert into claim_moves')) {
          await db.query(
            `update entities set meta = jsonb_set(meta, '{status}', '"retracted"') where id = 't:yen-carry-trade'`,
          );
        }
        return db.query(sql, params);
      },
    } as unknown as typeof db;
    assert.equal((await computeMoves(retractingTopic, now)).saved, 0, 'topic retracted while prices loaded');
    assert.equal((await db.query(`select 1 from claim_moves where claim_id = 1`)).rowCount, 0);
  }));

test('loadDiscoveryInput populates entityAliases with non-topic aliases only (I2)', () =>
  withSchema('topics_discover_entity_aliases', async (db) => {
    await seedBase(db);
    await db.query(`
      insert into entities (id, type, name, meta) values
        ('o:cloudflare', 'org', 'Cloudflare', '{}'::jsonb);
      insert into entity_aliases (entity_id, alias, mode) values
        ('p:alice', 'Alice Chen', 'word_ci'),
        ('o:cloudflare', 'Cloudflare', 'word_ci');
    `);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'Bitcoin crashed and Cloudflare situation and rate cut cycle and bond yield spike today.',
      daysAgo: 2,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      body: 'Bitcoin crashed and Cloudflare situation and rate cut cycle and bond yield spike again.',
      daysAgo: 1,
      triage: 'out',
    });
    await addFillerPosts(db);

    const input = await loadDiscoveryInput(db, NOW);
    const entityAliasIds = new Set(input.ctx.entityAliases.map((a) => a.entity_id));
    assert.equal(entityAliasIds.has('cg:bitcoin'), true, 'asset alias included');
    assert.equal(entityAliasIds.has('p:alice'), true, 'person alias included');
    assert.equal(entityAliasIds.has('o:cloudflare'), true, 'org alias included');
    assert.equal(entityAliasIds.has('t:rates'), false, 'topic alias excluded');

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Macro yield shock',
            phrases: ['Bitcoin crashed', 'Cloudflare situation', 'rate cut cycle', 'bond yield spike'],
            posts: [1, 2],
            targets: ['rates'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:macro-yield-shock']);
    const aliases = (
      await db.query(`select alias from entity_aliases where entity_id = 't:macro-yield-shock' order by alias`)
    ).rows.map((r) => r.alias);
    assert.deepEqual(aliases, ['bond yield spike', 'rate cut cycle']);
  }));

test('an already-in X post with the phrase and no episode yet gets the mention', () =>
  withSchema('topics_discover_in_mentions', async (db) => {
    await seedBase(db);
    await addPost(db, {
      id: 'x-alice-in',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 2,
      triage: 'in',
    });
    await addPost(db, {
      id: 'x-bob-in',
      authorId: 'p:bob',
      body: 'BOJ hike signals point to more yen carry trade unwinding this week.',
      daysAgo: 1,
      triage: 'in',
    });
    await addPost(db, {
      id: 'x-old-in',
      authorId: 'p:alice',
      body: 'Old yen carry trade post from over 90 days ago.',
      daysAgo: 100,
      triage: 'in',
    });
    await addFillerPosts(db);

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Yen carry trade',
            phrases: ['yen carry trade', 'carry trade unwinding'],
            posts: [1, 2],
            targets: ['rates'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:yen-carry-trade']);
    assert.equal(res.reread, 0, 'no out items needed triage flip');

    const mentions = (
      await db.query(
        `select item_id, entity_id, alias from item_mentions where entity_id = 't:yen-carry-trade' order by item_id`,
      )
    ).rows;
    assert.deepEqual(mentions, [
      { item_id: 'x-alice-in', entity_id: 't:yen-carry-trade', alias: 'yen carry trade' },
      { item_id: 'x-bob-in', entity_id: 't:yen-carry-trade', alias: 'yen carry trade' },
    ]);
  }));

test('fewer distinct authors than minAuthors returns early with no call', () =>
  withSchema('topics_discover_too_few_authors', async (db) => {
    await seedBase(db);
    // Multiple posts within 7 days, but all from a single author while minAuthors is 2.
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 2,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-alice-2',
      authorId: 'p:alice',
      body: 'More commentary on yen carry trade unwinding today.',
      daysAgo: 1,
      triage: 'out',
    });

    let called = false;
    const run: RunClaude = async () => {
      called = true;
      return { output: { topics: [] }, meta: meta(0.01) };
    };

    const res = await discoverOnce(db, { run, now: NOW });
    assert.equal(called, false, 'run must not be called when distinct authors < minAuthors');
    assert.deepEqual(res, { proposed: 0, created: [], refused: [], reread: 0, cost_usd: 0 });
    const callCount = (await db.query(`select count(*)::int as n from llm_calls where step = 'topics'`)).rows[0].n;
    assert.equal(callCount, 0);
  }));

test('discovery input includes auto crowd posts with no entity', () =>
  withSchema('topics_discover_auto_crowd', async (db) => {
    await seedBase(db);
    await db.query(`
      insert into x_accounts (handle, name, entity_id, origin, status) values
        ('stranger', 'Crowd Stranger', null, 'auto', 'active'),
        ('sleepy', 'Dormant Member', null, 'auto', 'dormant'),
        ('dropped', 'Removed Member', null, 'auto', 'removed');
    `);
    await addPost(db, {
      id: 'x-alice-1',
      authorId: 'p:alice',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 3,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-stranger-1',
      authorId: null,
      handle: 'stranger',
      body: 'Watching yen carry trade unwinding spread across funding desks.',
      daysAgo: 2,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-sleepy-1',
      authorId: null,
      handle: 'sleepy',
      body: 'Dormant crowd member comment about market structure.',
      daysAgo: 1,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-dropped-1',
      authorId: null,
      handle: 'dropped',
      body: 'Removed account post must stay out of discovery.',
      daysAgo: 1,
      triage: 'out',
    });

    const input = await loadDiscoveryInput(db, NOW);
    assert.deepEqual(
      input.posts.map((p) => ({ id: p.item_id, author_id: p.author_id, handle: input.handles.get(p.author_id) })),
      [
        { id: 'x-alice-1', author_id: 'p:alice', handle: 'alicechen' },
        { id: 'x-stranger-1', author_id: 'x:stranger', handle: 'stranger' },
        { id: 'x-sleepy-1', author_id: 'x:sleepy', handle: 'sleepy' },
      ],
    );

    await addFillerPosts(db);
    let promptUser = '';
    const run: RunClaude = async (req) => {
      promptUser = req.user;
      return {
        output: {
          topics: [
            {
              name: 'Yen carry trade',
              phrases: ['yen carry trade', 'carry trade unwinding'],
              posts: [1, 2],
              targets: ['rates'],
            },
          ],
        },
        meta: meta(0.01),
      };
    };

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:yen-carry-trade']);
    assert.match(promptUser, /@stranger:/);
    assert.ok(!promptUser.includes('@dropped:'));
    const entity = (
      await db.query(`select meta from entities where id = 't:yen-carry-trade'`)
    ).rows[0];
    assert.deepEqual([...entity.meta.discovered.authors].sort(), ['p:alice', 'x:stranger']);
  }));

test('the char cap keeps the most-liked posts', () =>
  withSchema('topics_discover_likes_cap', async (db) => {
    await seedBase(db);
    // compactText cuts each post to 280 chars (~300 chars per rendered line), so 1,200 posts
    // exceed the 300,000-char cap and leave ~200 out. Give the oldest posts the highest likes
    // and the newest posts the lowest/null likes so likes-first beats recency.
    const total = 1200;
    const ids: string[] = [];
    const urls: string[] = [];
    const bodies: string[] = [];
    const times: Date[] = [];
    const authors: (string | null)[] = [];
    const handles: string[] = [];
    const likes: (number | null)[] = [];
    const pad = 'a'.repeat(260);

    for (let i = 1; i <= total; i++) {
      const id = `p-${String(i).padStart(4, '0')}`;
      ids.push(id);
      urls.push(`https://x.com/alicechen/status/${id}`);
      bodies.push(`post ${id} ${pad}`);
      // Strictly increasing timestamps: p-0001 is oldest, p-1200 is newest.
      times.push(new Date(NOW.getTime() - (total - i) * 60_000));
      authors.push(i % 2 === 0 ? 'p:alice' : 'p:bob');
      handles.push(i % 2 === 0 ? 'alicechen' : 'bobray');
      if (i === 1) likes.push(500);
      else if (i === 2) likes.push(50);
      else if (i === total - 1) likes.push(1);
      else if (i === total) likes.push(null);
      else likes.push(10);
    }

    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle, likes)
       select id, 'x', url, 'Author on X', body, ts, 'out', author, handle, likes
       from unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[], $5::text[], $6::text[], $7::int[])
         as u(id, url, body, ts, author, handle, likes)`,
      [ids, urls, bodies, times, authors, handles, likes],
    );

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (line: string) => logs.push(line);
    let input: Awaited<ReturnType<typeof loadDiscoveryInput>>;
    try {
      input = await loadDiscoveryInput(db, NOW);
    } finally {
      console.log = origLog;
    }

    assert.ok(input.posts.length < total, `expected cap below ${total}, got ${input.posts.length}`);
    assert.ok(input.posts.some((p) => p.item_id === 'p-0001'), 'highest-liked oldest post is kept');
    assert.ok(input.posts.some((p) => p.item_id === 'p-0002'), '50-like old post is kept');
    assert.equal(input.posts.some((p) => p.item_id === `p-${total - 1}`), false, '1-like newest post is dropped');
    assert.equal(input.posts.some((p) => p.item_id === `p-${total}`), false, 'null-like newest post is dropped');

    // Kept posts are sorted back to time ascending and numbered 1..N.
    assert.equal(input.posts[0].item_id, 'p-0001');
    assert.equal(input.posts[0].n, 1);
    assert.equal(input.posts[1].item_id, 'p-0002');
    assert.equal(input.posts[1].n, 2);
    assert.equal(input.posts.at(-1)!.n, input.posts.length);

    const rendered = input.posts
      .map((p) => `[${p.n}] @${input.handles.get(p.author_id)}: ${p.text}`)
      .join('\n');
    assert.ok(rendered.length <= 300_000, `rendered length ${rendered.length} exceeds 300,000`);

    const leftOut = total - input.posts.length;
    assert.ok(
      logs.includes(`topics: input ${input.posts.length} posts, ${leftOut} left out by the cap`),
      `expected cap log, got: ${JSON.stringify(logs)}`,
    );
  }));

test('author bar counts accounts that posted, not crowd size', () =>
  withSchema('topics_discover_author_bar', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)`);

    // 600 crowd accounts (also seeded as followed people so counting crowd or followed entities would give 10).
    const handles: string[] = [];
    const ids: string[] = [];
    for (let i = 1; i <= 600; i++) {
      handles.push(`member${i}`);
      ids.push(`p:member${i}`);
    }
    await db.query(
      `insert into entities (id, type, name, meta)
       select id, 'person', h, jsonb_build_object('follow', true, 'x_handle', h)
       from unnest($1::text[], $2::text[]) as u(id, h)`,
      [ids, handles],
    );
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, status)
       select h, h, id, 'seed', 'active'
       from unnest($1::text[], $2::text[]) as u(h, id)`,
      [handles, ids],
    );
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, status)
       values ('removedposter', 'Removed', null, 'auto', 'removed')`,
    );

    // Only 3 active accounts post in the 7-day window (plus 1 removed and 1 old post that must not count).
    for (let i = 1; i <= 3; i++) {
      await addPost(db, {
        id: `p-active-${i}`,
        authorId: `p:member${i}`,
        handle: `member${i}`,
        body: `Recent post from member ${i}`,
        daysAgo: 1,
      });
    }
    await addPost(db, {
      id: 'p-removed',
      authorId: null,
      handle: 'removedposter',
      body: 'Post from removed account',
      daysAgo: 1,
    });
    await addPost(db, {
      id: 'p-old',
      authorId: 'p:member4',
      handle: 'member4',
      body: 'Post outside 7-day window',
      daysAgo: 10,
    });

    const prevEnv = process.env.FIBER_TOPIC_MIN_AUTHORS;
    delete process.env.FIBER_TOPIC_MIN_AUTHORS;
    try {
      const input = await loadDiscoveryInput(db, NOW);
      assert.equal(input.posts.length, 3);
      assert.equal(input.ctx.minAuthors, 2);

      // Adding 177 more distinct posters brings window posters to 180 -> round(180/60) = 3.
      const extraIds: string[] = [];
      const extraUrls: string[] = [];
      const extraBodies: string[] = [];
      const extraAuthors: string[] = [];
      const extraHandles: string[] = [];
      for (let i = 4; i <= 180; i++) {
        extraIds.push(`p-extra-${i}`);
        extraUrls.push(`https://x.com/member${i}/status/p-extra-${i}`);
        extraBodies.push(`Post from member ${i}`);
        extraAuthors.push(`p:member${i}`);
        extraHandles.push(`member${i}`);
      }
      await db.query(
        `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle)
         select id, 'x', url, 'Author on X', body, $6, 'out', author, handle
         from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
           as u(id, url, body, author, handle)`,
        [extraIds, extraUrls, extraBodies, extraAuthors, extraHandles, daysAgo(1)],
      );

      const grown = await loadDiscoveryInput(db, NOW);
      assert.equal(grown.posts.length, 180);
      assert.equal(grown.ctx.minAuthors, 3);
    } finally {
      if (prevEnv === undefined) delete process.env.FIBER_TOPIC_MIN_AUTHORS;
      else process.env.FIBER_TOPIC_MIN_AUTHORS = prevEnv;
    }
  }));

test('a handle with mixed entity-linked and entity-less items counts as one author', () =>
  withSchema('topics_discover_mixed_handle_author', async (db) => {
    await seedBase(db);
    // alicechen has x_accounts.entity_id = 'p:alice', one entity-linked post and one entity-less post.
    await addPost(db, {
      id: 'x-alice-linked',
      authorId: 'p:alice',
      handle: 'alicechen',
      body: 'The yen carry trade unwinding is pressuring global liquidity.',
      daysAgo: 3,
      triage: 'out',
    });
    await addPost(db, {
      id: 'x-alice-unlinked',
      authorId: null,
      handle: 'alicechen',
      body: 'More yen carry trade unwinding commentary from before promotion.',
      daysAgo: 2,
      triage: 'out',
    });

    const input = await loadDiscoveryInput(db, NOW);
    assert.deepEqual(
      input.posts.map((p) => ({ id: p.item_id, author_id: p.author_id })),
      [
        { id: 'x-alice-linked', author_id: 'p:alice' },
        { id: 'x-alice-unlinked', author_id: 'p:alice' },
      ],
    );

    // Only one distinct handle posted while minAuthors is 2 -> early return, no LLM call.
    let called = false;
    const earlyRun: RunClaude = async () => {
      called = true;
      return { output: { topics: [] }, meta: meta(0.01) };
    };
    const early = await discoverOnce(db, { run: earlyRun, now: NOW });
    assert.equal(called, false, 'mixed items from one handle must not pass distinctAuthors check');
    assert.deepEqual(early, { proposed: 0, created: [], refused: [], reread: 0, cost_usd: 0 });

    // Once a second distinct author posts, discovery runs and discovered.authors stores p:alice once.
    await addPost(db, {
      id: 'x-bob-1',
      authorId: 'p:bob',
      handle: 'bobray',
      body: 'BOJ signals point to more yen carry trade unwinding this week.',
      daysAgo: 1,
      triage: 'out',
    });
    await addFillerPosts(db);

    const run: RunClaude = async () => ({
      output: {
        topics: [
          {
            name: 'Yen carry trade',
            phrases: ['yen carry trade', 'carry trade unwinding'],
            posts: [1, 2, 3],
            targets: ['rates'],
          },
        ],
      },
      meta: meta(0.01),
    });

    const res = await discoverOnce(db, { run, now: NOW });
    assert.deepEqual(res.created, ['t:yen-carry-trade']);
    const entity = (
      await db.query(`select meta from entities where id = 't:yen-carry-trade'`)
    ).rows[0];
    assert.deepEqual([...entity.meta.discovered.authors].sort(), ['p:alice', 'p:bob']);
  }));
