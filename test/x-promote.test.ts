import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClaudeRequest, RunClaude } from '../src/llm.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { promoteAuthors } from '../src/x/promote.ts';
import { meta, withSchema } from './schema.ts';

const seedXSource = async (db: Parameters<Parameters<typeof withSchema>[1]>[0]) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)`);
};

test('a triaged-in stranger post gets a new auto person with no aliases', () => withSchema('x_promote_stranger', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into x_authors (handle, name, followers, automated, created_at) values
       ('alice', 'Alice Author', 5000, false, '2020-01-01T00:00:00Z'),
       ('emptyname', '   ', 2000, false, '2020-01-01T00:00:00Z')`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status) values
       ('alice', 'Alice Account', null, 'auto', 'active'),
       ('bob', 'Bob Account', null, 'auto', 'active')`,
  );
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle) values
       ('i-1', 'x', 'https://x.com/alice/status/1', 'Alice Author on X', 'Bitcoin breakout', '2026-12-11T10:00:00Z', 'in', null, 'alice'),
       ('i-2', 'x', 'https://x.com/alice/status/2', 'Alice Author on X', 'Solana fees', '2026-12-11T11:00:00Z', 'in', null, '@Alice'),
       ('i-3', 'x', 'https://x.com/bob/status/1', 'Bob Account on X', 'Bitcoin macro', '2026-12-11T10:00:00Z', 'in', null, 'bob'),
       ('i-4', 'x', 'https://x.com/emptyname/status/1', 'emptyname on X', 'Bitcoin spot', '2026-12-11T10:00:00Z', 'in', null, 'emptyname')`,
  );

  const res = await promoteAuthors(db);
  assert.deepEqual(res, { promoted: 3, linked: 4 });

  // Second pass is a no-op.
  assert.deepEqual(await promoteAuthors(db), { promoted: 0, linked: 0 });

  const entities = (
    await db.query(`select id, type, name, meta from entities order by id`)
  ).rows;
  assert.deepEqual(entities, [
    { id: 'p:x-alice', type: 'person', name: 'Alice Author', meta: { x_handle: 'alice', auto: true } },
    { id: 'p:x-bob', type: 'person', name: 'Bob Account', meta: { x_handle: 'bob', auto: true } },
    { id: 'p:x-emptyname', type: 'person', name: 'emptyname', meta: { x_handle: 'emptyname', auto: true } },
  ]);

  const aliases = (await db.query(`select entity_id, alias from entity_aliases`)).rows;
  assert.deepEqual(aliases, []);

  const items = (await db.query(`select id, author_id from items order by id`)).rows;
  assert.deepEqual(items, [
    { id: 'i-1', author_id: 'p:x-alice' },
    { id: 'i-2', author_id: 'p:x-alice' },
    { id: 'i-3', author_id: 'p:x-bob' },
    { id: 'i-4', author_id: 'p:x-emptyname' },
  ]);

  // x_accounts.entity_id is filled when null.
  const accounts = (await db.query(`select handle, entity_id from x_accounts order by handle`)).rows;
  assert.deepEqual(accounts, [
    { handle: 'alice', entity_id: 'p:x-alice' },
    { handle: 'bob', entity_id: 'p:x-bob' },
  ]);
}));

test('an existing followed person with the same x_handle is linked, not duplicated', () => withSchema('x_promote_existing', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
       ('p:ann', 'person', 'Ann Lee', '{"follow": true, "x_handle": " @AnnLee "}'::jsonb),
       ('p:dan', 'person', 'Dan Ray', '{"follow": true, "x_handle": "dan_other"}'::jsonb)`,
  );
  // ann has an x_accounts row with entity_id=null -> rule (b) matches p:ann and backfills x_accounts.entity_id.
  // dan has x_accounts.entity_id already set -> rule (a) uses it directly even if meta.x_handle differs.
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status) values
       ('annlee', 'Ann Lee', null, 'auto', 'active'),
       ('dan', 'Dan Ray', 'p:dan', 'seed', 'active')`,
  );
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle) values
       ('i-ann', 'x', 'https://x.com/annlee/status/1', 'Ann Lee on X', 'Bitcoin demand', '2026-12-11T10:00:00Z', 'in', null, 'annlee'),
       ('i-dan', 'x', 'https://x.com/dan/status/1', 'Dan Ray on X', 'Solana throughput', '2026-12-11T10:00:00Z', 'in', null, 'dan')`,
  );

  const res = await promoteAuthors(db);
  assert.deepEqual(res, { promoted: 0, linked: 2 });

  const entities = (await db.query(`select id from entities order by id`)).rows.map((r) => r.id);
  assert.deepEqual(entities, ['p:ann', 'p:dan']);

  const items = (await db.query(`select id, author_id from items order by id`)).rows;
  assert.deepEqual(items, [
    { id: 'i-ann', author_id: 'p:ann' },
    { id: 'i-dan', author_id: 'p:dan' },
  ]);

  const accounts = (await db.query(`select handle, entity_id from x_accounts order by handle`)).rows;
  assert.deepEqual(accounts, [
    { handle: 'annlee', entity_id: 'p:ann' },
    { handle: 'dan', entity_id: 'p:dan' },
  ]);
}));

test('an existing p:x-<handle> is reused', () => withSchema('x_promote_reuse_auto', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
       ('p:x-cara', 'person', 'Cara One', '{"x_handle": "cara", "auto": true}'::jsonb),
       ('p:x-nometa', 'person', 'No Meta', '{}'::jsonb)`,
  );
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle) values
       ('i-1', 'x', 'https://x.com/cara/status/1', 'Cara on X', 'Bitcoin rally', '2026-12-11T10:00:00Z', 'in', null, 'cara'),
       ('i-2', 'x', 'https://x.com/nometa/status/1', 'No Meta on X', 'Bitcoin rally', '2026-12-11T10:05:00Z', 'in', null, 'nometa')`,
  );

  const res = await promoteAuthors(db);
  assert.deepEqual(res, { promoted: 0, linked: 2 });

  const entities = (await db.query(`select id, name from entities order by id`)).rows;
  assert.deepEqual(entities, [
    { id: 'p:x-cara', name: 'Cara One' },
    { id: 'p:x-nometa', name: 'No Meta' },
  ]);

  const items = (await db.query(`select id, author_id from items order by id`)).rows;
  assert.deepEqual(items, [
    { id: 'i-1', author_id: 'p:x-cara' },
    { id: 'i-2', author_id: 'p:x-nometa' },
  ]);
}));

test('triage out posts are not promoted', () => withSchema('x_promote_triage_out', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle) values
       ('i-out', 'x', 'https://x.com/coffee/status/1', 'coffee on X', 'Good morning!', '2026-12-11T10:00:00Z', 'out', null, 'coffee')`,
  );

  const res = await promoteAuthors(db);
  assert.deepEqual(res, { promoted: 0, linked: 0 });

  assert.equal((await db.query(`select count(*)::int as n from entities`)).rows[0].n, 0);
  assert.equal((await db.query(`select author_id from items where id = 'i-out'`)).rows[0].author_id, null);
}));

test('an auto-promoted person with no claims is not in the People list', () => withSchema('x_promote_people_list', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name) values
       ('p:speaker', 'person', 'Claim Speaker'),
       ('cg:bitcoin', 'asset', 'Bitcoin')`,
  );
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle) values
       ('i-stranger', 'x', 'https://x.com/silent/status/1', 'silent on X', 'Bitcoin chatter', '2026-12-11T10:00:00Z', 'in', null, 'silent')`,
  );

  // Give p:speaker a live claim so we prove the People query returns speakers with live claims.
  const callId = (
    await db.query<{ id: string }>(
      `insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input)
       values ('arguments', 'episode', '1', 'x-v1', 'test', '{}'::jsonb) returning id::text`,
    )
  ).rows[0].id;
  const claimId = (
    await db.query<{ id: string }>(
      `insert into claims (statement, certainty, first_said_at, call_id, status)
       values ('Bitcoin will rise', 'likely', '2026-12-11T10:00:00Z', $1, 'live') returning id::text`,
      [callId],
    )
  ).rows[0].id;
  await db.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id)
     values ('entity', 'p:speaker', 'voices', 'claim', $1, $2)`,
    [claimId, callId],
  );

  const promoted = await promoteAuthors(db);
  assert.deepEqual(promoted, { promoted: 1, linked: 1 });

  // Mirrors listVoices(["person"]) in web/lib/claims.ts, which powers web/app/people/page.tsx.
  const people = (
    await db.query<{ id: string }>(
      `with hits as (
         select e.src_id as entity_id, c.id, c.statement, c.first_said_at as at, true as said
         from edges e join claims c on c.id::text = e.dst_id and c.status = 'live'
         where e.rel = 'voices' and e.src_kind = 'entity' and e.dst_kind = 'claim' and e.retracted_at is null
         union all
         select e.dst_id, c.id, c.statement, c.first_said_at, false
         from edges e join claims c on c.id::text = e.src_id and c.status = 'live'
         where e.rel = 'about' and e.src_kind = 'claim' and e.dst_kind = 'entity' and e.retracted_at is null
       )
       select en.id
       from hits h join entities en on en.id = h.entity_id
       where en.type = any($1::text[])
         and not exists (select 1 from edges al where al.rel = 'alias_of' and al.src_kind = 'entity' and al.src_id = en.id and al.retracted_at is null)
       group by en.id
       order by max(h.at) desc, en.name`,
      [['person']],
    )
  ).rows.map((r) => r.id);

  assert.deepEqual(people, ['p:speaker']);
  assert.equal(people.includes('p:x-silent'), false);
}));

test('pipelineOnce promotes triaged-in X posts before building X episodes', () => withSchema('x_promote_pipeline', async (db) => {
  await seedXSource(db);
  await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin')`);
  await db.query(`insert into entity_aliases (entity_id, alias, mode) values ('cg:bitcoin', 'Bitcoin', 'word_ci')`);
  await db.query(`insert into x_authors (handle, name) values ('newvoice', 'New Voice')`);
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle) values
       ('x-1', 'x', 'https://x.com/newvoice/status/1', 'New Voice on X', 'Bitcoin will hit $250k next year.', now(), 'in', null, 'newvoice')`,
  );

  // Mark topics discovery as already ran recently so pipelineOnce only invokes the arguments agent.
  await db.query(
    `insert into llm_calls (step, subject_kind, subject_id, prompt_version, model, input)
     values ('topics', 'corpus', 'all', 'topics-v1', 'test', '{}'::jsonb)`,
  );

  const seen: ClaudeRequest[] = [];
  const run: RunClaude = async (req) => {
    seen.push(req);
    return {
      output: { claims: [], links: [], new_entities: [] },
      meta: meta(),
    };
  };

  const sum = await pipelineOnce(db, { run, streams: false, context: false });
  assert.equal(sum.episodes, 1);
  assert.equal(sum.calls, 1);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].user.includes('Author (X post): New Voice [p:x-newvoice]'));

  const item = (await db.query(`select author_id from items where id = 'x-1'`)).rows[0];
  assert.equal(item.author_id, 'p:x-newvoice');
}));

test('retracted or non-person p:x-<handle> is skipped, leaving author_id and x_accounts.entity_id null', () => withSchema('x_promote_skip_retracted', async (db) => {
  await seedXSource(db);
  await db.query(
    `insert into entities (id, type, name, meta) values
       ('p:x-foo', 'person', 'Retracted Foo', '{"x_handle": "foo", "auto": true, "status": "retracted"}'::jsonb),
       ('p:x-bar', 'topic', 'Not A Person', '{}'::jsonb)`,
  );
  await db.query(
    `insert into x_accounts (handle, name, entity_id, origin, status) values
       ('foo', 'Foo', null, 'auto', 'active'),
       ('bar', 'Bar', null, 'auto', 'active')`,
  );
  await db.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, author_id, x_handle) values
       ('i-foo', 'x', 'https://x.com/foo/status/1', 'Foo on X', 'Bitcoin target', '2026-12-11T10:00:00Z', 'in', null, 'foo'),
       ('i-bar', 'x', 'https://x.com/bar/status/1', 'Bar on X', 'Solana target', '2026-12-11T10:00:00Z', 'in', null, 'bar')`,
  );

  const res = await promoteAuthors(db);
  assert.deepEqual(res, { promoted: 0, linked: 0 });

  const items = (await db.query(`select id, author_id from items order by id`)).rows;
  assert.deepEqual(items, [
    { id: 'i-bar', author_id: null },
    { id: 'i-foo', author_id: null },
  ]);

  const accounts = (await db.query(`select handle, entity_id from x_accounts order by handle`)).rows;
  assert.deepEqual(accounts, [
    { handle: 'bar', entity_id: null },
    { handle: 'foo', entity_id: null },
  ]);
}));
