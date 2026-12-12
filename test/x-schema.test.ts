import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadHandWritten } from '../src/registry.ts';
import { pollOnce } from '../src/poll.ts';
import { withSchema } from './schema.ts';

test('x tables accept a post item with its author', async () => {
  await withSchema('x_schema', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)`);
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

test('registry/entities.json has 138 followed persons with unique ids and x_handles', async () => {
  const entities = await loadHandWritten();
  const ids = new Set(entities.map((e) => e.id));
  assert.equal(ids.size, entities.length, 'entity ids must be unique');

  const followed = entities.filter((e) => e.meta.follow === true);
  assert.equal(followed.length, 138);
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
    assert.equal(followedCount, 138);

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
