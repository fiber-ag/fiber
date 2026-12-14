import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { transaction, type Db } from '../src/db/pool.ts';
import { undoRevision } from '../src/edits.ts';
import {
  addAccount,
  growCrowd,
  listCrowd,
  markDormant,
  removeAccount,
  syncSeeds,
  upsertAuthor,
} from '../src/x/crowd.ts';
import { fetchKaitoLists } from '../src/x/kaito.ts';
import type { XPost } from '../src/x/posts.ts';
import { pollX, type Reader } from '../src/x/read.ts';
import { withSchema } from './schema.ts';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-13T12:00:00Z');
const ACTOR = { actor: 'human:owner', reason: 'manual curation' };

async function seedXSource(db: Db) {
  await db.query(`insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)`);
}

async function seedTopic(db: Db, id: string, name: string) {
  await db.query(
    `insert into entities (id, type, name, meta) values ($1, 'topic', $2, '{}'::jsonb)`,
    [id, name],
  );
}

async function seedAuthor(
  db: Db,
  o: {
    handle: string;
    name?: string | null;
    followers?: number | null;
    automated?: boolean | null;
    createdAt?: Date | null;
  },
) {
  await db.query(
    `insert into x_authors (handle, name, followers, automated, created_at)
     values ($1, $2, $3, $4, $5)
     on conflict (handle) do update set
       name = excluded.name,
       followers = excluded.followers,
       automated = excluded.automated,
       created_at = excluded.created_at`,
    [
      o.handle,
      o.name === undefined ? `Name ${o.handle}` : o.name,
      o.followers === undefined ? 5000 : o.followers,
      o.automated === undefined ? false : o.automated,
      o.createdAt === undefined ? new Date(NOW_MS - 365 * DAY_MS) : o.createdAt,
    ],
  );
}

async function seedTopicItem(
  db: Db,
  o: {
    id: string;
    handle: string;
    topicIds: string[];
    likes: number | null;
    ingestedAt?: Date;
    url?: string;
  },
) {
  const url = o.url ?? `https://x.com/${o.handle}/status/${o.id}`;
  const ingestedAt = o.ingestedAt ?? new Date(NOW_MS - 3_600_000);
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, ingested_at, triage, x_handle, likes)
     values ($1, 'x', $2, 'Author on X', 'topic post body', $3, $3, 'in', $4, $5)`,
    [o.id, url, ingestedAt, o.handle, o.likes],
  );
  for (const tid of o.topicIds) {
    await db.query(
      `insert into item_mentions (item_id, entity_id, alias) values ($1, $2, $3)`,
      [o.id, tid, tid],
    );
  }
}

function makePost(overrides: Partial<XPost> = {}): XPost {
  return {
    id: '1',
    url: 'https://x.com/foo/status/1',
    handle: 'Foo',
    text: 'hello',
    created_at: new Date('2026-12-11T10:00:00Z'),
    kind: 'post',
    quoted_url: null,
    likes: 10,
    author: {
      name: 'Foo Bar',
      followers: 5000,
      automated: false,
      created_at: new Date('2016-03-01T10:00:00Z'),
    },
    ...overrides,
  };
}

test('upsertAuthor keeps the latest follower count', async () => {
  await withSchema('x_crowd_author', async (db) => {
    await upsertAuthor(db, makePost({ handle: '@Foo' }));

    const first = (await db.query(
      `select handle, name, followers, automated, created_at, seen_at from x_authors where handle = 'foo'`,
    )).rows[0];
    assert.equal(first.handle, 'foo');
    assert.equal(first.name, 'Foo Bar');
    assert.equal(first.followers, 5000);
    assert.equal(first.automated, false);
    assert.deepEqual(first.created_at, new Date('2016-03-01T10:00:00Z'));
    assert.ok(first.seen_at instanceof Date);

    await transaction(db, async (client) => {
      await upsertAuthor(
        client,
        makePost({
          handle: 'FOO',
          author: {
            name: 'Foo Baz',
            followers: 7500,
            automated: true,
            created_at: new Date('2016-03-01T10:00:00Z'),
          },
        }),
      );
    });

    const rows = (await db.query(
      `select handle, name, followers, automated, created_at, seen_at from x_authors`,
    )).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].handle, 'foo');
    assert.equal(rows[0].name, 'Foo Baz');
    assert.equal(rows[0].followers, 7500);
    assert.equal(rows[0].automated, true);
    assert.deepEqual(rows[0].created_at, new Date('2016-03-01T10:00:00Z'));
    assert.ok(rows[0].seen_at.getTime() >= first.seen_at.getTime());
  });
});

test('syncSeeds adds followed people and never revives removed', async () => {
  await withSchema('x_crowd_seeds', async (db) => {
    await db.query(
      `insert into entities (id, type, name, meta) values
         ('p:ann', 'person', 'Ann Lee', $1),
         ('p:bob', 'person', 'Bob Ross', $2),
         ('p:bad', 'person', 'Bad Handle', $3),
         ('p:carol', 'person', 'Carol', $4)`,
      [
        { follow: true, x_handle: '@Ann' },
        { follow: true, x_handle: 'Bob_1' },
        { follow: true, x_handle: 'bad handle!' },
        { follow: false, x_handle: 'carol' },
      ],
    );
    await db.query(
      `insert into x_accounts (handle, name, entity_id, origin, status)
       values ('bob_1', 'Bob Ross', 'p:bob', 'seed', 'removed')`,
    );

    const inserted = await syncSeeds(db);
    assert.equal(inserted, 1);

    const rows = (await db.query(
      `select handle, name, entity_id, origin, status from x_accounts order by handle`,
    )).rows;
    assert.deepEqual(rows, [
      { handle: 'ann', name: 'Ann Lee', entity_id: 'p:ann', origin: 'seed', status: 'active' },
      { handle: 'bob_1', name: 'Bob Ross', entity_id: 'p:bob', origin: 'seed', status: 'removed' },
    ]);

    assert.equal(await syncSeeds(db), 0);
  });
});

test('growth adds top authors that pass the filter', async () => {
  await withSchema('x_crowd_growth_filter', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:zeta', 'Zeta');
    await seedTopic(db, 't:alpha', 'Alpha');

    // Already active account (should not be re-added or counted as skipped).
    await db.query(
      `insert into x_accounts (handle, name, origin, status) values ('existing_active', 'Existing', 'seed', 'active')`,
    );
    await seedAuthor(db, { handle: 'existing_active' });
    await seedTopicItem(db, { id: 'it-active', handle: 'existing_active', topicIds: ['t:alpha'], likes: 999 });

    // Removed account -> skipped.
    await db.query(
      `insert into x_accounts (handle, name, origin, status) values ('removed_user', 'Removed', 'auto', 'removed')`,
    );
    await seedAuthor(db, { handle: 'removed_user' });
    await seedTopicItem(db, { id: 'it-removed', handle: 'removed_user', topicIds: ['t:alpha'], likes: 900 });

    // Low followers (500) -> skipped.
    await seedAuthor(db, { handle: 'small_acct', followers: 500 });
    await seedTopicItem(db, { id: 'it-small', handle: 'small_acct', topicIds: ['t:alpha'], likes: 800 });

    // Null followers -> skipped.
    await seedAuthor(db, { handle: 'null_foll', followers: null });
    await seedTopicItem(db, { id: 'it-nullf', handle: 'null_foll', topicIds: ['t:alpha'], likes: 750 });

    // Automated -> skipped.
    await seedAuthor(db, { handle: 'bot_acct', automated: true });
    await seedTopicItem(db, { id: 'it-bot', handle: 'bot_acct', topicIds: ['t:alpha'], likes: 700 });

    // Young account (30 days) -> skipped.
    await seedAuthor(db, { handle: 'young_acct', createdAt: new Date(NOW_MS - 30 * DAY_MS) });
    await seedTopicItem(db, { id: 'it-young', handle: 'young_acct', topicIds: ['t:alpha'], likes: 600 });

    // Null created_at -> skipped.
    await seedAuthor(db, { handle: 'null_age', createdAt: null });
    await seedTopicItem(db, { id: 'it-nullage', handle: 'null_age', topicIds: ['t:alpha'], likes: 550 });

    // Yesterday's item -> ignored (not ingested today UTC).
    await seedAuthor(db, { handle: 'yesterday_ok' });
    await seedTopicItem(db, {
      id: 'it-yest',
      handle: 'yesterday_ok',
      topicIds: ['t:alpha'],
      likes: 500,
      ingestedAt: new Date('2026-12-12T23:59:59Z'),
    });

    // Good author with two items today: best item mentions both t:zeta and t:alpha -> lowest topic id (t:alpha) wins.
    await seedAuthor(db, { handle: 'good_top', name: 'Top Analyst', followers: 12345 });
    await seedTopicItem(db, {
      id: 'it-good-low',
      handle: 'good_top',
      topicIds: ['t:zeta'],
      likes: 40,
    });
    await seedTopicItem(db, {
      id: 'it-good-best',
      handle: 'good_top',
      topicIds: ['t:zeta', 't:alpha'],
      likes: 250,
    });

    // Second good author with fewer likes.
    await seedAuthor(db, { handle: 'good_second', name: 'Second Analyst', followers: 1000, createdAt: new Date(NOW_MS - 90 * DAY_MS) });
    await seedTopicItem(db, {
      id: 'it-good-2',
      handle: 'good_second',
      topicIds: ['t:zeta'],
      likes: 100,
    });

    const res = await growCrowd(db, { now: () => NOW_MS, env: {} });
    assert.deepEqual(res, { added: ['good_top', 'good_second'], skipped: 6 });

    const rows = (
      await db.query(
        `select handle, name, followers, entity_id, origin, status, added_reason, added_at, newest_at, backfilled_to
         from x_accounts
         where handle in ('good_top', 'good_second')
         order by handle`,
      )
    ).rows;
    assert.deepEqual(rows, [
      {
        handle: 'good_second',
        name: 'Second Analyst',
        followers: 1000,
        entity_id: null,
        origin: 'auto',
        status: 'active',
        added_reason: 'topic t:zeta: https://x.com/good_second/status/it-good-2',
        added_at: new Date(NOW_MS),
        newest_at: new Date(NOW_MS),
        backfilled_to: null,
      },
      {
        handle: 'good_top',
        name: 'Top Analyst',
        followers: 12345,
        entity_id: null,
        origin: 'auto',
        status: 'active',
        added_reason: 'topic t:alpha: https://x.com/good_top/status/it-good-best',
        added_at: new Date(NOW_MS),
        newest_at: new Date(NOW_MS),
        backfilled_to: null,
      },
    ]);
  });
});

test('kaito lists skip brand accounts and put VC people ahead of likes', async () => {
  await withSchema('x_crowd_growth_kaito', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:alpha', 'Alpha');
    for (const [handle, likes] of [['okx', 900], ['analyst', 300], ['vc_partner', 50]] as const) {
      await seedAuthor(db, { handle });
      await seedTopicItem(db, { id: `it-${handle}`, handle, topicIds: ['t:alpha'], likes });
    }
    const kaito = { brand: new Set(['okx']), vc: new Set(['vc_partner']) };

    const res = await growCrowd(db, { now: () => NOW_MS, env: {}, loadKaito: async () => kaito });

    assert.deepEqual(res, { added: ['vc_partner', 'analyst'], skipped: 1 });
  });
});

test('without kaito lists growth ranks by likes alone', async () => {
  await withSchema('x_crowd_growth_no_kaito', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:alpha', 'Alpha');
    for (const [handle, likes] of [['okx', 900], ['vc_partner', 50]] as const) {
      await seedAuthor(db, { handle });
      await seedTopicItem(db, { id: `it-${handle}`, handle, topicIds: ['t:alpha'], likes });
    }

    const res = await growCrowd(db, { now: () => NOW_MS, env: {}, loadKaito: async () => null });

    assert.deepEqual(res, { added: ['okx', 'vc_partner'], skipped: 0 });
  });
});

test('fetchKaitoLists reads brand and VC handles, and a VC person is never a brand', async () => {
  const files: Record<string, unknown> = {
    'vc/vc_twitter_affiliations.json': [
      { remarks: { twitter_username: '@Hosseeb' } },
      { remarks: { twitter_username: 'justinsuntron' } },
    ],
    'crypto_companies/crypto_companies.json': [
      { remarks: { twitter_handle: 'OKX' } },
      { remarks: { twitter_handle: 'justinsuntron' } },
      { remarks: { twitter_handle: '' } },
    ],
  };
  const fetchFn = (async (url: string) => {
    const file = url.split('/main/')[1];
    return new Response(JSON.stringify(files[file] ?? [{ remarks: { twitter_handle: 'other_brand' } }]));
  }) as unknown as typeof fetch;

  const lists = await fetchKaitoLists(fetchFn);

  assert.deepEqual([...lists.vc].sort(), ['hosseeb', 'justinsuntron']);
  assert.deepEqual([...lists.brand].sort(), ['okx', 'other_brand']);
});

test('fetchKaitoLists fails on an HTTP error', async () => {
  const fetchFn = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(fetchKaitoLists(fetchFn), /HTTP 404/);
});

test('at most 20 a day and 7 per topic', async () => {
  await withSchema('x_crowd_growth_caps', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:one', 'One');

    // 30 good authors on one topic -> only top 7 by likes added.
    for (let i = 1; i <= 30; i++) {
      const handle = `one_${String(i).padStart(2, '0')}`;
      await seedAuthor(db, { handle });
      await seedTopicItem(db, {
        id: `it-one-${i}`,
        handle,
        topicIds: ['t:one'],
        likes: i * 10,
      });
    }

    const r1 = await growCrowd(db, { now: () => NOW_MS, env: {} });
    assert.equal(r1.added.length, 7);
    assert.deepEqual(r1.added, ['one_30', 'one_29', 'one_28', 'one_27', 'one_26', 'one_25', 'one_24']);
    assert.equal(r1.skipped, 23);

    // Add 3 more topics with 10 good authors each; second run on same UTC day must honor already-added today (7 on t:one, 7 total).
    for (const [tid, baseLikes] of [
      ['t:two', 500],
      ['t:three', 300],
      ['t:four', 100],
    ] as const) {
      await seedTopic(db, tid, tid);
      for (let i = 1; i <= 10; i++) {
        const handle = `${tid.slice(2)}_${String(i).padStart(2, '0')}`;
        await seedAuthor(db, { handle });
        await seedTopicItem(db, {
          id: `it-${tid}-${i}`,
          handle,
          topicIds: [tid],
          likes: baseLikes + i,
        });
      }
    }

    const r2 = await growCrowd(db, { now: () => NOW_MS + 60_000, env: {} });
    assert.equal(r2.added.length, 13, '7 + 13 = 20 max auto additions per day');
    assert.equal(r2.added.filter((h) => h.startsWith('one_')).length, 0);
    assert.equal(r2.added.filter((h) => h.startsWith('two_')).length, 7);
    assert.equal(r2.added.filter((h) => h.startsWith('three_')).length, 6);
    assert.equal(r2.added.filter((h) => h.startsWith('four_')).length, 0);

    // Third run same day hits daily cap immediately.
    const r3 = await growCrowd(db, { now: () => NOW_MS + 120_000, env: {} });
    assert.deepEqual(r3, { added: [], skipped: 0 });
  });
});

test('growth stops at FIBER_X_CROWD_MAX', async () => {
  await withSchema('x_crowd_max', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:macro', 'Macro');

    // 2 active, 1 dormant, 1 removed -> only active counts toward FIBER_X_CROWD_MAX.
    await db.query(
      `insert into x_accounts (handle, origin, status) values
         ('act1', 'seed', 'active'),
         ('act2', 'seed', 'active'),
         ('dorm1', 'auto', 'dormant'),
         ('rem1', 'auto', 'removed')`,
    );

    for (let i = 1; i <= 5; i++) {
      const handle = `cand_${i}`;
      await seedAuthor(db, { handle });
      await seedTopicItem(db, { id: `m-${i}`, handle, topicIds: ['t:macro'], likes: i * 100 });
    }

    const r1 = await growCrowd(db, { now: () => NOW_MS, env: { FIBER_X_CROWD_MAX: '4' } });
    assert.deepEqual(r1.added, ['cand_5', 'cand_4']);

    const r2 = await growCrowd(db, { now: () => NOW_MS, env: { FIBER_X_CROWD_MAX: '4' } });
    assert.deepEqual(r2, { added: [], skipped: 0 });
  });
});

test('growth stops when reader used >= 90% of its share on each of the last 3 UTC days', async () => {
  await withSchema('x_crowd_reader_pressure', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:rates', 'Rates');

    await seedAuthor(db, { handle: 'good_a' });
    await seedTopicItem(db, { id: 'p-a', handle: 'good_a', topicIds: ['t:rates'], likes: 100 });
    await seedAuthor(db, { handle: 'good_b' });
    await seedTopicItem(db, { id: 'p-b', handle: 'good_b', topicIds: ['t:rates'], likes: 90 });

    // dailyItems = 1000 -> readerShare = 700 -> 90% = 630.
    const env = { FIBER_X_DAILY_MAX: '1000' };

    // Day -3: 630 (fresh+backfill); Day -2: 630 (fresh); Day -1: 629 fresh + 50 topic (topic must NOT count).
    await db.query(
      `insert into x_runs (started_at, actor, handles, since, items, cost_usd, pass) values
         ('2026-12-10T10:00:00Z', 'a', array['x'], '2026-12-10T00:00:00Z', 400, 0.064, 'fresh'),
         ('2026-12-10T15:00:00Z', 'a', array['x'], '2026-12-10T00:00:00Z', 230, 0.0368, 'backfill'),
         ('2026-12-11T10:00:00Z', 'a', array['x'], '2026-12-11T00:00:00Z', 630, 0.1008, 'fresh'),
         ('2026-12-12T10:00:00Z', 'a', array['x'], '2026-12-12T00:00:00Z', 629, 0.10064, 'fresh'),
         ('2026-12-12T11:00:00Z', 'a', array['topic:t:rates'], '2026-12-11T11:00:00Z', 50, 0.008, 'topic')`,
    );

    // Day -1 is at 629 < 630 -> growth still runs.
    const r1 = await growCrowd(db, { now: () => NOW_MS, env: { ...env, FIBER_X_CROWD_MAX: '1' } });
    assert.deepEqual(r1.added, ['good_a']);

    // Add 1 more backfill item on Day -1 -> all 3 previous UTC days now >= 630 -> growth stops.
    await db.query(
      `insert into x_runs (started_at, actor, handles, since, items, cost_usd, pass)
       values ('2026-12-12T20:00:00Z', 'a', array['x'], '2026-12-12T00:00:00Z', 1, 0.00016, 'backfill')`,
    );
    const r2 = await growCrowd(db, { now: () => NOW_MS, env });
    assert.deepEqual(r2, { added: [], skipped: 0 });
  });
});

test('removed accounts are never re-added by growth', async () => {
  await withSchema('x_crowd_removed_never_readded', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:sol', 'Solana');

    await db.query(
      `insert into x_accounts (handle, name, origin, status) values ('banned_one', 'Banned', 'auto', 'active')`,
    );
    await removeAccount(db, '@Banned_One', ACTOR);

    await seedAuthor(db, { handle: 'banned_one', name: 'Banned', followers: 50_000 });
    await seedTopicItem(db, { id: 'it-ban', handle: 'banned_one', topicIds: ['t:sol'], likes: 5000 });

    const res = await growCrowd(db, { now: () => NOW_MS, env: {} });
    assert.deepEqual(res, { added: [], skipped: 1 });

    const row = (await db.query(`select status, origin from x_accounts where handle = 'banned_one'`)).rows[0];
    assert.deepEqual(row, { status: 'removed', origin: 'auto' });
  });
});

test('markDormant after 30 days', async () => {
  await withSchema('x_crowd_dormant', async (db) => {
    await seedXSource(db);
    await db.query(
      `insert into x_accounts (handle, origin, status, added_at, newest_at) values
         ('old_post', 'auto', 'active', $1, $4),
         ('recent_post', 'auto', 'active', $1, $2),
         ('no_post_old', 'seed', 'active', $2, $4),
         ('no_post_new', 'seed', 'active', $3, null),
         ('already_dormant', 'auto', 'dormant', $1, $2),
         ('already_removed', 'auto', 'removed', $1, $2)`,
      [
        new Date(NOW_MS - 60 * DAY_MS),
        new Date(NOW_MS - 31 * DAY_MS),
        new Date(NOW_MS - 10 * DAY_MS),
        new Date(NOW_MS - 900_000),
      ],
    );
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, ingested_at, triage, x_handle) values
         ('it-old', 'x', 'https://x.com/old_post/status/1', 'Old on X', 'old post', $1, $1, 'out', 'old_post'),
         ('it-rec', 'x', 'https://x.com/recent_post/status/1', 'Rec on X', 'recent post', $2, $2, 'out', 'recent_post')`,
      [new Date(NOW_MS - 31 * DAY_MS), new Date(NOW_MS - 10 * DAY_MS)],
    );

    const n = await markDormant(db, NOW_MS);
    assert.equal(n, 2);

    const rows = (
      await db.query(`select handle, status from x_accounts order by handle`)
    ).rows;
    assert.deepEqual(rows, [
      { handle: 'already_dormant', status: 'dormant' },
      { handle: 'already_removed', status: 'removed' },
      { handle: 'no_post_new', status: 'active' },
      { handle: 'no_post_old', status: 'dormant' },
      { handle: 'old_post', status: 'dormant' },
      { handle: 'recent_post', status: 'active' },
    ]);
  });
});

test('remove then undo restores active', async () => {
  await withSchema('x_crowd_remove_undo', async (db) => {
    await db.query(
      `insert into x_accounts (handle, origin, status, added_reason) values
         ('alice', 'auto', 'active', 'topic t:sol: https://x.com/alice/status/1'),
         ('bob', 'seed', 'dormant', null)`,
    );

    const r1 = await removeAccount(db, '@Alice', ACTOR);
    assert.equal(r1.handle, 'alice');
    assert.equal((await db.query(`select status from x_accounts where handle = 'alice'`)).rows[0].status, 'removed');

    const rev = (await db.query(`select edit, target_table, target_id, before, after from revisions where id = $1`, [r1.revisionId])).rows[0];
    assert.equal(rev.edit, 'remove_x_account');
    assert.equal(rev.target_table, 'x_accounts');
    assert.equal(rev.target_id, 'alice');
    assert.equal(rev.before.status, 'active');
    assert.equal(rev.after.status, 'removed');

    await undoRevision(db, r1.revisionId, { actor: 'human:owner', reason: 'mistake' });
    assert.equal((await db.query(`select status from x_accounts where handle = 'alice'`)).rows[0].status, 'active');

    // Removing a dormant account and undoing restores dormant.
    const r2 = await removeAccount(db, 'bob', ACTOR);
    assert.equal((await db.query(`select status from x_accounts where handle = 'bob'`)).rows[0].status, 'removed');
    await undoRevision(db, r2.revisionId, { actor: 'human:owner', reason: 'mistake' });
    assert.equal((await db.query(`select status from x_accounts where handle = 'bob'`)).rows[0].status, 'dormant');
  });
});

test('add of a removed handle sets owner/active and undo respects history', async () => {
  await withSchema('x_crowd_add_undo', async (db) => {
    await seedXSource(db);
    await db.query(
      `insert into x_accounts (handle, origin, status, added_reason)
       values ('revived', 'auto', 'removed', 'topic t:sol: https://x.com/revived/status/1')`,
    );

    const r1 = await addAccount(db, '@Revived', ACTOR);
    assert.equal(r1.handle, 'revived');
    assert.deepEqual(
      (await db.query(`select origin, status, added_reason from x_accounts where handle = 'revived'`)).rows[0],
      { origin: 'owner', status: 'active', added_reason: ACTOR.reason },
    );

    // Undo restores prior removed/auto state.
    await undoRevision(db, r1.revisionId, { actor: 'human:owner', reason: 'undo revive' });
    assert.deepEqual(
      (await db.query(`select origin, status, added_reason from x_accounts where handle = 'revived'`)).rows[0],
      { origin: 'auto', status: 'removed', added_reason: 'topic t:sol: https://x.com/revived/status/1' },
    );

    // Brand new handle with no items/entity_id -> undo deletes row.
    const r2 = await addAccount(db, '@Fresh_One', ACTOR);
    assert.equal((await db.query(`select count(*)::int as n from x_accounts where handle = 'fresh_one'`)).rows[0].n, 1);
    await undoRevision(db, r2.revisionId, { actor: 'human:owner', reason: 'undo fresh' });
    assert.equal((await db.query(`select count(*)::int as n from x_accounts where handle = 'fresh_one'`)).rows[0].n, 0);

    // Brand new handle with stored items -> undo sets status='removed' instead of deleting.
    const r3 = await addAccount(db, '@Has_Posts', ACTOR);
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage, x_handle)
       values ('it-hp', 'x', 'https://x.com/has_posts/status/1', 'Has on X', 'body', now(), 'in', 'has_posts')`,
    );
    await undoRevision(db, r3.revisionId, { actor: 'human:owner', reason: 'undo with history' });
    assert.deepEqual(
      (await db.query(`select status from x_accounts where handle = 'has_posts'`)).rows,
      [{ status: 'removed' }],
    );

    // Brand new handle with entity_id set -> undo sets status='removed' instead of deleting.
    const r4 = await addAccount(db, '@Has_Entity', ACTOR);
    await db.query(
      `insert into entities (id, type, name, meta) values ('p:x-has_entity', 'person', 'Has Entity', '{}'::jsonb)`,
    );
    await db.query(`update x_accounts set entity_id = 'p:x-has_entity' where handle = 'has_entity'`);
    await undoRevision(db, r4.revisionId, { actor: 'human:owner', reason: 'undo with entity' });
    assert.deepEqual(
      (await db.query(`select status, entity_id from x_accounts where handle = 'has_entity'`)).rows,
      [{ status: 'removed', entity_id: 'p:x-has_entity' }],
    );

    // listCrowd returns the expected shape.
    const list = await listCrowd(db);
    assert.equal(list.length, 3);
    assert.ok(list.every((r) => typeof r.handle === 'string' && r.added_at instanceof Date));
  });
});

test('cli x crowd list, add, remove end-to-end', async () => {
  await withSchema('x_crowd_cli', async (db) => {
    const schema: string = (await db.query('select current_schema() as s')).rows[0].s;
    const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
    url.searchParams.set('options', `-csearch_path=${schema},public`);
    const env = { ...process.env, DATABASE_URL: url.href };

    const usage = execFileSync(process.execPath, ['src/cli.ts'], { encoding: 'utf8', env });
    assert.match(usage, /x crowd <list \| add @HANDLE --reason TEXT \| remove @HANDLE --reason TEXT>/);

    const addOut = execFileSync(
      process.execPath,
      ['src/cli.ts', 'x', 'crowd', 'add', '@Alice_Dev', '--reason', 'good macro thread'],
      { encoding: 'utf8', env },
    );
    assert.match(addOut, /alice_dev/);
    assert.match(addOut, /revision \d+/);

    const listOut = execFileSync(process.execPath, ['src/cli.ts', 'x', 'crowd', 'list'], { encoding: 'utf8', env });
    assert.match(listOut, /alice_dev/);
    assert.match(listOut, /owner/);
    assert.match(listOut, /active/);
    assert.match(listOut, /good macro thread/);

    const rmOut = execFileSync(
      process.execPath,
      ['src/cli.ts', 'x', 'crowd', 'remove', '@Alice_Dev', '--reason', 'too noisy'],
      { encoding: 'utf8', env },
    );
    assert.match(rmOut, /alice_dev/);
    assert.match(rmOut, /revision \d+/);

    const row = (await db.query(`select status, origin from x_accounts where handle = 'alice_dev'`)).rows[0];
    assert.deepEqual(row, { status: 'removed', origin: 'owner' });

    // Missing --reason fails.
    assert.throws(() => {
      execFileSync(process.execPath, ['src/cli.ts', 'x', 'crowd', 'add', '@Bob'], {
        encoding: 'utf8',
        env,
        stdio: 'pipe',
      });
    });
  });
});

test('growCrowd and addAccount set newest_at = added_at so pollX reads from added time, not 7 days back', async () => {
  await withSchema('x_crowd_newest_at_cursor', async (db) => {
    await seedXSource(db);
    await seedTopic(db, 't:sol', 'Solana');
    await seedAuthor(db, { handle: 'auto_new' });
    await seedTopicItem(db, { id: 'it-auto-new', handle: 'auto_new', topicIds: ['t:sol'], likes: 120 });

    const g = await growCrowd(db, { now: () => NOW_MS, env: {} });
    assert.deepEqual(g.added, ['auto_new']);

    const autoRow = (
      await db.query<{ added_at: Date; newest_at: Date | null }>(
        `select added_at, newest_at from x_accounts where handle = 'auto_new'`,
      )
    ).rows[0];
    assert.deepEqual(autoRow.newest_at, autoRow.added_at);
    assert.deepEqual(autoRow.newest_at, new Date(NOW_MS));

    await addAccount(db, '@Owner_New', ACTOR);
    const ownerRow = (
      await db.query<{ added_at: Date; newest_at: Date | null }>(
        `select added_at, newest_at from x_accounts where handle = 'owner_new'`,
      )
    ).rows[0];
    assert.ok(ownerRow.newest_at instanceof Date, 'addAccount new row must set newest_at');
    assert.deepEqual(ownerRow.newest_at, ownerRow.added_at);

    // Poll each account separately (pollX batches by newest_at; test both cursors individually via reader calls).
    const pollTime = Math.max(NOW_MS, ownerRow.added_at.getTime()) + 3_600_000;
    const seenAuto: Date[] = [];
    const readAuto: Reader = async (_handles, since) => {
      seenAuto.push(since);
      return { raw: [], cost_usd: null };
    };
    await db.query(`update x_accounts set status = 'removed' where handle = 'owner_new'`);
    await pollX(db, { read: readAuto, now: () => pollTime, env: {} });
    assert.deepEqual(seenAuto, [autoRow.added_at]);

    await db.query(`update x_accounts set status = 'removed' where handle = 'auto_new'`);
    await db.query(`update x_accounts set status = 'active' where handle = 'owner_new'`);
    const seenOwner: Date[] = [];
    const readOwner: Reader = async (_handles, since) => {
      seenOwner.push(since);
      return { raw: [], cost_usd: null };
    };
    await pollX(db, { read: readOwner, now: () => pollTime, env: {} });
    assert.deepEqual(seenOwner, [ownerRow.added_at]);
  });
});
