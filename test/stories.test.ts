import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import type { RunClaude } from '../src/llm.ts';
import { storyCandidates, storiesOnce } from '../src/pipeline/stories.ts';
import { meta, withSchema } from './schema.ts';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T10:00:00Z');
const since = new Date(0);

async function seed(db: Db) {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-a', 'rss', 'https://a.example/feed', 1);
    insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('cg:solana', 'asset', 'Solana');
  `);
}

async function claim(db: Db, o: { id: number; statement: string; day: number; about?: string; certainty?: string; target?: string }) {
  await db.query(
    `insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values ($1::bigint, 'arguments', 'v1', 'test', '', 'episode', $1::text) on conflict (id) do nothing`, [1000 + o.id]);
  await db.query(
    `insert into claims (id, statement, certainty, target, first_said_at, call_id) values ($1::bigint, $2, $3, $4, $5, $1::bigint + 1000)`,
    [o.id, o.statement, o.certainty ?? 'likely', o.target ?? null, new Date(T0 + o.day * DAY)]);
  await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id) values ('claim', $1, 'about', 'entity', $2, $3)`, [String(o.id), o.about ?? 'cg:bitcoin', 1000 + o.id]);
}

const answering = (byClaim: Record<string, object>, before?: () => Promise<void>): RunClaude => async ({ user }) => {
  await before?.();
  return { output: byClaim[/Claim (\d+)/.exec(user)![1]], meta: meta(0.001) };
};

const storyOf = async (db: Db, id: string) =>
  (await db.query(`select dst_id from edges where rel = 'in_story' and src_id = $1 and retracted_at is null`, [id])).rows[0]?.dst_id ?? null;

test('prints are not eligible', async () => {
  await withSchema('stories_elig', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Bitcoin traded at $90,000', day: 0, certainty: 'certain', target: 'price' });
    await claim(db, { id: 2, statement: 'Bitcoin could reach $200,000', day: 0 });
    let asked: string[] = [];
    const run: RunClaude = async ({ user }) => { asked.push(/Claim (\d+)/.exec(user)![1]); return { output: { none: true }, meta: meta() }; };
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['2']);
  });
});

test('short rss items are not eligible, long ones are', async () => {
  await withSchema('stories_short', async (db) => {
    await seed(db);
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 's-a', 'https://a.example/1', 'short', 'a headline', now(), 'in'), ('i2', 's-a', 'https://a.example/2', 'long', $1, now(), 'in')`, ['x'.repeat(400)]);
    await db.query(`insert into episodes (id, source_id, kind, url, title) values (1, 's-a', 'article', 'u1', 't'), (2, 's-a', 'article', 'u2', 't')`);
    await db.query(`insert into episode_items (episode_id, item_id) values (1, 'i1'), (2, 'i2')`);
    for (const id of [1, 2]) {
      await claim(db, { id, statement: `Bitcoin custody claim ${id}`, day: 0 });
      await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values ($1, $1, 0, 't', 0, 1, now())`, [id]);
      await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', $1, 'evidenced_by', 'span', $1)`, [String(id)]);
    }
    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => { asked.push(/Claim (\d+)/.exec(user)![1]); return { output: { none: true }, meta: meta() }; };
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['2']);
  });
});

test('desk opens a story then files into it', async () => {
  await withSchema('stories_open', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Quantum computers could break Bitcoin signatures', day: 0 });
    await claim(db, { id: 2, statement: 'Developers debate a quantum-resistant Bitcoin upgrade', day: 2 });
    const storyId = async () => String((await db.query(`select id from stories`)).rows[0]?.id);
    let offered: unknown;
    const run: RunClaude = async ({ user }) => {
      const id = /Claim (\d+)/.exec(user)![1];
      if (id === '2') offered = (await storyCandidates(db, id)).map((c) => [c.title, c.recent]);
      return { output: id === '1' ? { new_title: 'Quantum threat to crypto' } : { story_id: await storyId() }, meta: meta() };
    };
    const sum = await storiesOnce(db, { run, since });
    assert.deepEqual({ calls: sum.calls, filed: sum.filed, created: sum.created, errors: sum.errors }, { calls: 2, filed: 2, created: 1, errors: 0 });
    const s = (await db.query(`select id::text, title, opened_at, last_claim_at from stories`)).rows;
    assert.equal(s.length, 1);
    assert.equal(s[0].title, 'Quantum threat to crypto');
    assert.equal(await storyOf(db, '1'), s[0].id);
    assert.equal(await storyOf(db, '2'), s[0].id);
    assert.equal(s[0].opened_at.getTime(), T0);
    assert.equal(s[0].last_claim_at.getTime(), T0 + 2 * DAY);
    assert.deepEqual(offered, [['Quantum threat to crypto', ['Quantum computers could break Bitcoin signatures']]]);
  });
});

test('a story_id not among candidates is dropped', async () => {
  await withSchema('stories_drop', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Quantum computers could break Bitcoin signatures', day: 0 });
    await storiesOnce(db, { run: answering({ 1: { story_id: '999' } }), since });
    assert.equal(await storyOf(db, '1'), null);
    assert.deepEqual((await db.query(`select dropped from llm_calls where step = 'story'`)).rows[0].dropped, ['story 999 not a candidate']);
  });
});

test('desk follows merged_into', async () => {
  await withSchema('stories_merged', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Quantum computers could break Bitcoin signatures', day: 0 });
    await claim(db, { id: 2, statement: 'Quantum risk is overstated for Bitcoin', day: 1 });
    await storiesOnce(db, { run: answering({ 1: { new_title: 'Quantum threat A' } }), since, limit: 1 });
    const s1 = (await db.query(`select id::text from stories`)).rows[0].id;
    const s2 = (await db.query(`insert into stories (title, opened_at, last_claim_at) values ('Quantum threat B', now(), now()) returning id::text`)).rows[0].id;
    const run = answering({ 2: { story_id: s1 } }, async () => {
      await db.query(`update stories set status = 'merged', merged_into = $2 where id = $1`, [s1, s2]);
    });
    await storiesOnce(db, { run, since });
    assert.equal(await storyOf(db, '2'), s2);
  });
});

test('none is re-offered when a story opens on its entities', async () => {
  await withSchema('stories_none', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'A lone remark about Bitcoin custody', day: 0 });
    await storiesOnce(db, { run: answering({ 1: { none: true } }), since });
    assert.equal((await storiesOnce(db, { run: answering({}), since })).calls, 0, 'nothing changed');
    await claim(db, { id: 2, statement: 'Bitcoin custody rules tighten across Europe', day: 1 });
    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => {
      const id = /Claim (\d+)/.exec(user)![1];
      asked.push(id);
      return { output: id === '2' ? { new_title: 'Bitcoin custody rules' } : { none: true }, meta: meta() };
    };
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['2']);
    asked.length = 0;
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['1'], 'claim 1 is offered again once a story opened on its entity');
    assert.equal((await storiesOnce(db, { run, since })).calls, 0);
  });
});

test('re-running files nothing new', async () => {
  await withSchema('stories_rerun', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Quantum computers could break Bitcoin signatures', day: 0 });
    const run = answering({ 1: { new_title: 'Quantum threat to crypto' } });
    assert.equal((await storiesOnce(db, { run, since })).calls, 1);
    assert.equal((await storiesOnce(db, { run, since })).calls, 0);
    assert.equal((await db.query(`select 1 from stories`)).rowCount, 1);
  });
});

test('a merged claim with one long and one short evidence item is eligible', async () => {
  await withSchema('stories_mixed', async (db) => {
    await seed(db);
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 's-a', 'https://a.example/1', 'short', 'a headline', now(), 'in'), ('i2', 's-a', 'https://a.example/2', 'long', $1, now(), 'in')`, ['x'.repeat(400)]);
    await db.query(`insert into episodes (id, source_id, kind, url, title) values (1, 's-a', 'article', 'u1', 't'), (2, 's-a', 'article', 'u2', 't')`);
    await db.query(`insert into episode_items (episode_id, item_id) values (1, 'i1'), (2, 'i2')`);
    await claim(db, { id: 1, statement: 'Bitcoin custody claim', day: 0 });
    for (const sp of [1, 2]) {
      await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values ($1, $1, 0, 't', 0, 1, now())`, [sp]);
      await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', '1', 'evidenced_by', 'span', $1)`, [String(sp)]);
    }
    const sum = await storiesOnce(db, { run: answering({ 1: { none: true } }), since });
    assert.equal(sum.calls, 1);
  });
});

test('a re-offered claim that keeps erroring stops after the cap', async () => {
  await withSchema('stories_cap', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'A lone remark about Bitcoin custody', day: 0 });
    await storiesOnce(db, { run: answering({ 1: { none: true } }), since });
    await claim(db, { id: 2, statement: 'Bitcoin custody rules tighten across Europe', day: 1 });
    await db.query(`insert into stories (title, opened_at, last_claim_at) values ('Custody', now(), now())`);
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', '2', 'in_story', 'story', (select max(id)::text from stories))`);
    const run: RunClaude = async () => ({ output: null, meta: { ...meta(), error: 'boom' } });
    const calls: number[] = [];
    for (let i = 0; i < 5; i++) calls.push((await storiesOnce(db, { run, since })).calls);
    assert.deepEqual(calls, [1, 1, 1, 0, 0]);
  });
});

test('an ambiguous answer is an error', async () => {
  await withSchema('stories_ambiguous', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Quantum computers could break Bitcoin signatures', day: 0 });
    const sum = await storiesOnce(db, { run: answering({ 1: { story_id: null, new_title: 'A story', none: true } }), since });
    assert.equal(sum.errors, 1);
    assert.equal((await db.query(`select 1 from stories`)).rowCount, 0);
    assert.match((await db.query(`select error from llm_calls where step = 'story'`)).rows[0].error, /exactly one/);
  });
});
