import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { migrate } from '../src/db/migrate.ts';
import { loadHandWritten } from '../src/registry.ts';
import { pollOnce } from '../src/poll.ts';
import { withSchema } from './schema.ts';

test('x tables accept a post item with its author', async () => {
  await withSchema('x_schema', async (db) => {
    await db.query(`insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee')`);
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage, author_id)
       values ('post-1', 'x', 'https://x.com/ann/status/1', 'Ann post', 'hello', '2026-12-11T10:00:00Z', 'in', 'p:ann')`,
    );
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage)
       values ('post-null', 'x', 'https://x.com/ann/status/2', 'Other', 'body', '2026-12-11T10:05:00Z', 'out')`,
    );
    await db.query(
      `insert into x_cursors (entity_id, newest_at) values ('p:ann', '2026-12-11T10:00:00Z')`,
    );
    const run = (await db.query(
      `insert into x_runs (actor, handles, since, items, cost_usd, error)
       values ('apify/tweet-scraper', $1, '2026-12-11T09:00:00Z', 1, 0.0025, null)
       returning id, started_at, actor, handles, items, cost_usd, error`,
      [['ann']],
    )).rows[0];

    const author = (await db.query(`select author_id from items where id = 'post-1'`)).rows[0].author_id;
    assert.equal(author, 'p:ann');
    const nullAuthor = (await db.query(`select author_id from items where id = 'post-null'`)).rows[0].author_id;
    assert.equal(nullAuthor, null);

    const cursor = (await db.query(`select entity_id, read_at is not null as has_read_at from x_cursors where entity_id = 'p:ann'`)).rows[0];
    assert.deepEqual(cursor, { entity_id: 'p:ann', has_read_at: true });

    assert.ok(run.id);
    assert.ok(run.started_at instanceof Date);
    assert.equal(run.actor, 'apify/tweet-scraper');
    assert.deepEqual(run.handles, ['ann']);
    assert.equal(run.items, 1);
    assert.equal(run.cost_usd, '0.0025');
    assert.equal(run.error, null);

    await assert.rejects(
      () => db.query(`insert into x_cursors (entity_id, newest_at) values ('p:missing', now())`),
      /foreign key/i,
    );
  });
});

test('registry/entities.json has 139 followed persons with unique ids and x_handles', async () => {
  const entities = await loadHandWritten();
  const ids = new Set(entities.map((e) => e.id));
  assert.equal(ids.size, entities.length, 'entity ids must be unique');

  const followed = entities.filter((e) => e.meta.follow === true);
  assert.equal(followed.length, 139);
  for (const e of followed) {
    assert.equal(e.type, 'person', `${e.id} must be a person`);
    assert.equal(typeof e.meta.x_handle, 'string', `${e.id} must have a string x_handle`);
    assert.ok((e.meta.x_handle as string).trim().length > 0, `${e.id} must have a non-empty x_handle`);
  }

  const jeremy = entities.find((e) => e.id === 'p:jeremy-allaire');
  assert.equal(jeremy?.meta.x_handle, 'jerallaire');
  assert.equal(jeremy?.meta.follow, true);

  const trump = entities.find((e) => e.id === 'p:donald-trump');
  assert.equal(trump?.meta.follow, undefined);
});

test('migrations alone create the x source', async () => {
  await withSchema('x_source_migration', async (db) => {
    const { rows } = await db.query(`select id, kind, url, tier, retired_at from sources where id = 'x'`);
    assert.deepEqual(rows, [{ id: 'x', kind: 'x', url: 'https://x.com', tier: 2, retired_at: null }]);
  });
});

test('registry entities and x source seed cleanly and poll skips x without error', async () => {
  await withSchema('x_seed', async (db) => {
    const entities = await loadHandWritten();
    const sources: { id: string; kind: string; url: string; tier: number; about?: string; extract?: 'gate' | 'always'; speech?: boolean }[] =
      JSON.parse(await readFile(new URL('../registry/sources.json', import.meta.url), 'utf8'));

    const xSource = sources.find((s) => s.id === 'x');
    assert.deepEqual(xSource, { id: 'x', kind: 'x', url: 'https://x.com', tier: 2 });

    for (const e of entities) {
      await db.query(
        `insert into entities (id, type, name, meta) values ($1, $2, $3, $4)
         on conflict (id) do update set type = excluded.type, name = excluded.name, meta = excluded.meta`,
        [e.id, e.type, e.name, e.meta],
      );
      await db.query(
        `insert into entity_aliases (entity_id, alias, mode)
         select $1, * from unnest($2::text[], $3::text[])`,
        [e.id, e.aliases.map((a) => a.alias), e.aliases.map((a) => a.mode)],
      );
    }
    for (const s of sources) {
      await db.query(
        `insert into sources (id, kind, url, tier, about, extract, speech) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (id) do update set kind = excluded.kind, url = excluded.url, tier = excluded.tier, about = excluded.about, extract = excluded.extract`,
        [s.id, s.kind, s.url, s.tier, s.about ?? null, s.extract ?? 'always', s.speech ?? s.kind === 'stream'],
      );
    }

    const followedCount = (await db.query(
      `select count(*)::int as n from entities where type = 'person' and (meta->>'follow')::boolean is true`,
    )).rows[0].n;
    assert.equal(followedCount, 139);

    // Confirm pollOnce ignores kind = 'x' without fetching or recording a poll_error when APIFY_TOKEN is unset.
    await db.query(`delete from sources where id <> 'x'`);
    const origApifyToken = process.env.APIFY_TOKEN;
    delete process.env.APIFY_TOKEN;
    try {
      await pollOnce(db);
    } finally {
      if (origApifyToken === undefined) delete process.env.APIFY_TOKEN;
      else process.env.APIFY_TOKEN = origApifyToken;
    }
    const xRow = (await db.query(`select kind, polled_at, poll_error from sources where id = 'x'`)).rows[0];
    assert.deepEqual(xRow, { kind: 'x', polled_at: null, poll_error: null });
  });
});

test('045 creates x_accounts and copies cursors', async () => {
  await withSchema('x_crowd_045', async (db) => {
    await db.query(`
      drop table if exists x_accounts;
      drop table if exists x_authors;
      drop table if exists x_usage_checks;
      drop index if exists items_x_handle;
      alter table items drop column if exists x_handle;
      alter table items drop column if exists likes;
      delete from migrations where name = '045_x_crowd.sql';
    `);

    await db.query(
      `insert into entities (id, type, name, meta) values ('p:ann', 'person', 'Ann Lee', $1)`,
      [{ follow: true, x_handle: 'Ann' }],
    );
    await db.query(
      `insert into x_cursors (entity_id, newest_at, read_at, backfilled_to)
       values ('p:ann', '2026-12-11T10:00:00Z', '2026-12-11T10:05:00Z', '2026-12-01T00:00:00Z')`,
    );
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage, author_id)
       values ('post-1', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'hello', '2026-12-11T10:00:00Z', 'in', 'p:ann')`,
    );
    await db.query(
      `insert into x_runs (actor, handles, since, items, cost_usd, error) values
         ('apify/tweet-scraper', $1, '2026-12-11T09:00:00Z', 50, null, null),
         ('apify/tweet-scraper', $1, '2026-12-11T08:00:00Z', 50, 0.1234, null)`,
      [['ann']],
    );

    const applied = await migrate(db);
    assert.deepEqual(applied, ['045_x_crowd.sql']);

    const accounts = (await db.query(
      `select handle, name, entity_id, origin, status, newest_at, backfilled_to, read_at from x_accounts`,
    )).rows;
    assert.equal(accounts.length, 1);
    assert.deepEqual(accounts[0], {
      handle: 'ann',
      name: 'Ann Lee',
      entity_id: 'p:ann',
      origin: 'seed',
      status: 'active',
      newest_at: new Date('2026-12-11T10:00:00Z'),
      backfilled_to: new Date('2026-12-01T00:00:00Z'),
      read_at: new Date('2026-12-11T10:05:00Z'),
    });

    // Legacy x_cursors stays intact.
    const cursors = (await db.query(`select entity_id from x_cursors`)).rows;
    assert.deepEqual(cursors, [{ entity_id: 'p:ann' }]);

    const item = (await db.query(`select x_handle, likes from items where id = 'post-1'`)).rows[0];
    assert.deepEqual(item, { x_handle: 'ann', likes: null });

    const runs = (await db.query(`select items, cost_usd from x_runs order by since desc`)).rows;
    assert.equal(Number(runs[0].cost_usd), 0.008);
    assert.equal(Number(runs[1].cost_usd), 0.1234);

    // x_authors and x_usage_checks tables exist and accept rows.
    await db.query(`insert into x_authors (handle, name, followers, automated) values ('ann', 'Ann Lee', 1000, false)`);
    await db.query(
      `insert into x_usage_checks (cycle_start, actual_usd, estimated_usd, warning)
       values ('2026-12-10T00:00:00Z', 0.50, 0.48, null)`,
    );
  });
});
