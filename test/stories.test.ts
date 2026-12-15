import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import type { RunClaude } from '../src/llm.ts';
import { transaction } from '../src/db/pool.ts';
import { ARGUMENTS_PROMPT } from '../src/pipeline/arguments.ts';
import { pendingEpisodeCount } from '../src/pipeline/run.ts';
import { mergeStories, retireStories, storyCandidates, storiesOnce, storyMergeOnce } from '../src/pipeline/stories.ts';
import { storyStagesOnce } from '../src/pipeline/story-stages.ts';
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

const newStory = async (db: Db, title: string, openedDay: number, lastDay = openedDay) =>
  (await db.query(`insert into stories (title, opened_at, last_claim_at) values ($1, $2, $3) returning id::text`, [title, new Date(T0 + openedDay * DAY), new Date(T0 + lastDay * DAY)])).rows[0].id as string;
const file = (db: Db, claimId: number, storyId: string) =>
  db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', $1, 'in_story', 'story', $2)`, [String(claimId), storyId]);
const about = (db: Db, claimId: number, entity: string) =>
  db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', $1, 'about', 'entity', $2) on conflict do nothing`, [String(claimId), entity]);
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
      await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values ($1, $1, 0, $2, 0, 1, now())`, [id, id === 1 ? 'short a headline' : 'x'.repeat(400)]);
      await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', $1, 'evidenced_by', 'span', $1)`, [String(id)]);
    }
    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => { asked.push(/Claim (\d+)/.exec(user)![1]); return { output: { none: true }, meta: meta() }; };
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['2']);
  });
});

test('a headline claim stays ineligible after its item gets full text', async () => {
  await withSchema('stories_short_fetched', async (db) => {
    await seed(db);
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values ('i1', 's-a', 'https://a.example/1', 'short', 'a headline', now(), 'in')`);
    await db.query(`insert into episodes (id, source_id, kind, url, title) values (1, 's-a', 'article', 'u1', 't')`);
    await db.query(`insert into episode_items (episode_id, item_id) values (1, 'i1')`);
    await claim(db, { id: 1, statement: 'Bitcoin custody claim', day: 0 });
    await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values (1, 1, 0, 'short a headline', 0, 16, now())`);
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', '1', 'evidenced_by', 'span', '1')`);
    await db.query(`update items set article_text = $1 where id = 'i1'`, ['x'.repeat(400)]);
    assert.equal((await storiesOnce(db, { run: answering({ 1: { none: true } }), since })).calls, 0, 'eligibility reads what was argued, not the text fetched later');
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

test('none is re-offered only when a later story shares two of its entities', async () => {
  await withSchema('stories_none', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'A lone remark about Bitcoin and Solana custody', day: 0 });
    await about(db, 1, 'cg:solana');
    await storiesOnce(db, { run: answering({ 1: { none: true } }), since });
    assert.equal((await storiesOnce(db, { run: answering({}), since })).calls, 0, 'nothing changed');
    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => {
      const id = /Claim (\d+)/.exec(user)![1];
      asked.push(id);
      return { output: id === '2' ? { new_title: 'Bitcoin ETF flows' } : id === '3' ? { new_title: 'Solana custody on bitcoin rails' } : { none: true }, meta: meta() };
    };
    await claim(db, { id: 2, statement: 'Bitcoin ETF flows turn positive', day: 1 });
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['2']);
    assert.equal((await storiesOnce(db, { run, since })).calls, 0, 'a story sharing only bitcoin does not re-offer it');
    await claim(db, { id: 3, statement: 'Solana custody arrives on bitcoin rails', day: 2 });
    await about(db, 3, 'cg:solana');
    asked.length = 0;
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['3']);
    asked.length = 0;
    await storiesOnce(db, { run, since });
    assert.deepEqual(asked, ['1'], 'claim 1 is offered again once a story opened on two of its entities');
    assert.equal((await storiesOnce(db, { run, since })).calls, 0);
  });
});

test('a none claim is re-offered at most twice per prompt version', async () => {
  await withSchema('stories_none_cap', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'A lone remark about Bitcoin and Solana custody', day: 0 });
    await about(db, 1, 'cg:solana');
    const asks: number[] = [];
    for (let i = 0; i < 4; i++) {
      // Each round a new story opens on both of claim 1's entities.
      await claim(db, { id: 10 + i, statement: `Solana custody development ${i}`, day: 1 + i });
      await about(db, 10 + i, 'cg:solana');
      await file(db, 10 + i, await newStory(db, `Custody ${i}`, 1 + i));
      asks.push((await storiesOnce(db, { run: answering({ 1: { none: true } }), since })).calls);
    }
    assert.deepEqual(asks, [1, 1, 1, 0], 'first ask, two re-offers, then never again');
  });
});

test('pending claims: never-asked first, then oldest said first', async () => {
  await withSchema('stories_order', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'A lone remark about Bitcoin and Solana custody', day: 0 });
    await about(db, 1, 'cg:solana');
    await storiesOnce(db, { run: answering({ 1: { none: true } }), since });
    await claim(db, { id: 2, statement: 'Solana custody rules tighten', day: 1 });
    await about(db, 2, 'cg:solana');
    await file(db, 2, await newStory(db, 'Custody', 1));
    await claim(db, { id: 3, statement: 'Newest said, filed first by id', day: 5 });
    await claim(db, { id: 4, statement: 'Oldest said, higher id', day: 3 });
    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => { asked.push(/Claim (\d+)/.exec(user)![1]); return { output: { none: true }, meta: meta() }; };
    for (let i = 0; i < 3; i++) await storiesOnce(db, { run, since, limit: 1 });
    assert.deepEqual(asked, ['4', '3', '1']);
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
      await db.query(`insert into spans (id, episode_id, ord, text, char_start, char_end, said_at) values ($1, $1, 0, $2, 0, 1, now())`, [sp, sp === 1 ? 't' : 'x'.repeat(400)]);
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
    await about(db, 1, 'cg:solana');
    await storiesOnce(db, { run: answering({ 1: { none: true } }), since });
    await claim(db, { id: 2, statement: 'Bitcoin custody rules tighten across Europe', day: 1 });
    await about(db, 2, 'cg:solana');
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


test('mergeStories moves edges and keeps the survivor id', async () => {
  await withSchema('stories_merge', async (db) => {
    await seed(db);
    for (const id of [1, 2, 3, 4]) await claim(db, { id, statement: `Quantum claim ${id}`, day: id });
    const s1 = await newStory(db, 'Quantum A', 0, 2);
    const s2 = await newStory(db, 'Quantum B', 1, 4);
    await file(db, 1, s1); await file(db, 2, s1); await file(db, 3, s2); await file(db, 4, s2);
    const moved = await transaction(db, (tx) => mergeStories(tx, s1, s2, null));
    assert.equal(moved, 2);
    for (const id of [1, 2, 3, 4]) assert.equal(await storyOf(db, String(id)), s1);
    const loser = (await db.query(`select status, merged_into::text from stories where id = $1`, [s2])).rows[0];
    assert.deepEqual([loser.status, loser.merged_into], ['merged', s1]);
    assert.equal((await db.query(`select count(*)::int n from edges where rel = 'in_story' and dst_id = $1 and retracted_at is not null`, [s2])).rows[0].n, 2);
    assert.equal((await db.query(`select last_claim_at from stories where id = $1`, [s1])).rows[0].last_claim_at.getTime(), T0 + 4 * DAY);
  });
});

test('retireStories closes stale stories only', async () => {
  await withSchema('stories_retire', async (db) => {
    const now = new Date(T0 + 10 * DAY);
    const idle = async (title: string, h: number) => {
      const at = new Date(now.getTime() - h * 3_600_000);
      return (await db.query(`insert into stories (title, opened_at, last_claim_at) values ($1, $2, $2) returning id::text`, [title, at])).rows[0].id as string;
    };
    const stale = await idle('stale', 73), fresh = await idle('fresh', 71);
    assert.equal(await retireStories(db, now), 1);
    const status = async (id: string) => (await db.query(`select status from stories where id = $1`, [id])).rows[0].status;
    assert.deepEqual([await status(stale), await status(fresh)], ['closed', 'open']);
  });
});

test('storyMergeOnce pairs only stories sharing enough entities and asks each pair once', async () => {
  await withSchema('stories_merge_once', async (db) => {
    await seed(db);
    await db.query(`insert into entities (id, type, name) values ('cg:ethereum', 'asset', 'Ethereum')`);
    const a = await newStory(db, 'Quantum A', 0), b = await newStory(db, 'Quantum B', 1), c = await newStory(db, 'Other', 2);
    for (const id of [1, 2, 3, 4, 5]) await claim(db, { id, statement: `claim ${id}`, day: id });
    await about(db, 1, 'cg:solana'); await about(db, 3, 'cg:solana');
    await file(db, 1, a); await file(db, 2, a); await file(db, 3, b); await file(db, 4, b); await file(db, 5, c);
    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => { asked.push(user); return { output: { same: false, reason: 'different' }, meta: meta(0.001) }; };
    const first = await storyMergeOnce(db, { run });
    assert.deepEqual({ pairs: first.pairs, calls: first.calls, merged: first.merged }, { pairs: 1, calls: 1, merged: 0 });
    assert.match(asked[0], /Quantum A/);
    assert.match(asked[0], /Quantum B/);
    assert.equal((await storyMergeOnce(db, { run })).calls, 0);
    assert.deepEqual((await db.query(`select subject_kind, subject_id from llm_calls where step = 'story-merge'`)).rows, [{ subject_kind: 'pair', subject_id: `${a}:${b}` }]);
    assert.equal((await storyMergeOnce(db, { run, minShared: 1 })).pairs, 2, 'a looser threshold adds the pairs sharing bitcoin only');
  });
});

test('storyMergeOnce merges into the earlier story', async () => {
  await withSchema('stories_merge_yes', async (db) => {
    await seed(db);
    const late = await newStory(db, 'Late', 3), early = await newStory(db, 'Early', 0);
    await claim(db, { id: 1, statement: 'one', day: 0 }); await claim(db, { id: 2, statement: 'two', day: 3 });
    for (const id of [1, 2]) await about(db, id, 'cg:solana');
    await file(db, 1, early); await file(db, 2, late);
    const sum = await storyMergeOnce(db, { run: async () => ({ output: { same: true, reason: 'same' }, meta: meta() }) });
    assert.equal(sum.merged, 1);
    assert.equal(await storyOf(db, '2'), early);
    assert.equal((await db.query(`select merged_into::text from stories where id = $1`, [late])).rows[0].merged_into, early);
  });
});

test('a pair answered under an older prompt version is pending again', async () => {
  await withSchema('stories_merge_version', async (db) => {
    await seed(db);
    const a = await newStory(db, 'A', 0), b = await newStory(db, 'B', 1);
    await claim(db, { id: 1, statement: 'one', day: 0 }); await claim(db, { id: 2, statement: 'two', day: 1 });
    for (const id of [1, 2]) await about(db, id, 'cg:solana');
    await file(db, 1, a); await file(db, 2, b);
    await db.query(`insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id) values ('story-merge', 'v0', 'test', '', 'pair', $1)`, [`${a}:${b}`]);
    const run: RunClaude = async () => ({ output: { same: false, reason: 'no' }, meta: meta() });
    assert.equal((await storyMergeOnce(db, { run })).calls, 1);
    assert.equal((await storyMergeOnce(db, { run })).calls, 0);
  });
});

test('storyStagesOnce runs the merge stage only when none succeeded in the last 24h', async () => {
  await withSchema('stories_stages_gate', async (db) => {
    await seed(db);
    const open = async (title: string) => (await db.query(`insert into stories (title, opened_at, last_claim_at) values ($1, now(), now()) returning id::text`, [title])).rows[0].id as string;
    const a = await open('Quantum A'), b = await open('Quantum B');
    await claim(db, { id: 1, statement: 'one', day: 0 }); await claim(db, { id: 2, statement: 'two', day: 1 });
    for (const id of [1, 2]) await about(db, id, 'cg:solana');
    await file(db, 1, a); await file(db, 2, b);
    const run: RunClaude = async () => ({ output: { same: false, reason: 'no' }, meta: meta(0.001) });
    const prior = (hours: number) => db.query(
      `insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id, created_at) values ('story-merge', 'v0', 'test', '', 'pair', 'x:y', now() - $1 * interval '1 hour')`, [hours]);
    await prior(1);
    assert.equal((await storyStagesOnce(db, { run, since })).merge, null);
    await db.query(`delete from llm_calls where step = 'story-merge'`);
    await prior(25);
    assert.equal((await storyStagesOnce(db, { run, since })).merge?.calls, 1);
  });
});

test('a recently closed story is a candidate, and filing into it reopens it', async () => {
  await withSchema('stories_reopen', async (db) => {
    await seed(db);
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    const closed = async (title: string, lastDaysAgo: number) => (await db.query(
      `insert into stories (title, opened_at, last_claim_at, status) values ($1, $2, $3, 'closed') returning id::text`, [title, ago(lastDaysAgo + 2), ago(lastDaysAgo)])).rows[0].id as string;
    const recent = await closed('Quantum threat to crypto', 4), old = await closed('Old quantum scare', 9);
    await db.query(`insert into claims (id, statement, certainty, first_said_at) values (1, 'Quantum computers could break Bitcoin signatures', 'likely', $1)`, [ago(0)]);
    const offered = (await storyCandidates(db, '1')).map((c) => c.id);
    assert.ok(offered.includes(recent), 'closed 4 days ago is on offer');
    assert.ok(!offered.includes(old), 'closed 9 days ago is not');
    await storiesOnce(db, { run: answering({ 1: { story_id: recent } }), since });
    assert.equal(await storyOf(db, '1'), recent);
    assert.equal((await db.query(`select status from stories where id = $1`, [recent])).rows[0].status, 'open');
  });
});

test('filing an older claim moves opened_at back, and a merge keeps the earliest opened_at', async () => {
  await withSchema('stories_opened_at', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Developers debate a quantum-resistant Bitcoin upgrade', day: 3 });
    const s = await newStory(db, 'Quantum threat', 5);
    await claim(db, { id: 2, statement: 'Quantum computers could break Bitcoin signatures', day: 1 });
    await storiesOnce(db, { run: answering({ 1: { story_id: s }, 2: { story_id: s } }), since });
    const row = (await db.query(`select opened_at, last_claim_at from stories where id = $1`, [s])).rows[0];
    assert.equal(row.opened_at.getTime(), T0 + DAY);
    assert.equal(row.last_claim_at.getTime(), T0 + 5 * DAY);
    const earlier = await newStory(db, 'Earlier quantum', 0);
    await transaction(db, (tx) => mergeStories(tx, s, earlier, null));
    assert.equal((await db.query(`select opened_at from stories where id = $1`, [s])).rows[0].opened_at.getTime(), T0);
  });
});

test('retracted claims are left out of candidates, ranking, merge views and merge pairing', async () => {
  await withSchema('stories_live_only', async (db) => {
    await seed(db);
    await db.query(`insert into entities (id, type, name) values ('cg:ethereum', 'asset', 'Ethereum')`);
    const a = await newStory(db, 'Story A', 0), b = await newStory(db, 'Story B', 1);
    for (const id of [1, 2, 3]) await claim(db, { id, statement: `statement ${id}`, day: id });
    await about(db, 1, 'cg:solana'); await about(db, 2, 'cg:solana');
    await file(db, 1, a); await file(db, 2, b);
    await claim(db, { id: 4, statement: 'Solana and Ethereum bridge launch', day: 4, about: 'cg:solana' });
    await about(db, 4, 'cg:ethereum');
    await claim(db, { id: 5, statement: 'retracted ethereum remark', day: 0, about: 'cg:ethereum' });
    await file(db, 5, b);
    await db.query(`update claims set status = 'retracted' where id in (1, 5)`);
    const offered = await storyCandidates(db, '4');
    assert.deepEqual(offered.map((c) => [c.title, c.recent]), [['Story B', ['statement 2']], ['Story A', []]],
      'B ranks first on its live solana claim; the retracted claims are neither shown nor counted');
    const run: RunClaude = async () => ({ output: { same: false, reason: 'no' }, meta: meta() });
    assert.equal((await storyMergeOnce(db, { run, minShared: 1 })).pairs, 0, 'A shares solana with B only through a retracted claim');
  });
});

test('storyStagesOnce holds while article episodes wait for the arguments prompt', async () => {
  await withSchema('stories_stages_hold', async (db) => {
    await seed(db);
    await claim(db, { id: 1, statement: 'Quantum computers could break Bitcoin signatures', day: 0 });
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values ('i1', 's-a', 'https://a.example/1', 'long', $1, now(), 'in')`, ['x'.repeat(400)]);
    await db.query(`insert into episodes (id, source_id, kind, url, title, published_at) values (1, 's-a', 'article', 'u1', 't', now())`);
    await db.query(`insert into episode_items (episode_id, item_id) values (1, 'i1')`);
    await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, said_at) values (1, 0, $1, 0, 400, now())`, ['x'.repeat(400)]);
    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => { asked.push(user); return { output: { none: true }, meta: meta() }; };
    const held = await storyStagesOnce(db, { run, since, holdForArguments: { maxAgeDays: 7 } });
    assert.deepEqual({ held: held.held, stories: held.stories }, { held: 1, stories: null });
    assert.deepEqual(asked, []);
    assert.equal((await storyStagesOnce(db, { run, since })).stories?.calls, 1, 'without the hold (fiber stories) the stages run');
    await db.query(`insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id) values ('arguments', $1, 'test', '', 'episode', '1')`, [ARGUMENTS_PROMPT]);
    assert.equal((await storyStagesOnce(db, { run, since, holdForArguments: { maxAgeDays: 7 } })).held, 0, 'argued at the current prompt: no longer held');
  });
});

test('storyStagesOnce holds while X episodes wait for the arguments prompt', async () => {
  await withSchema('stories_stages_hold_x', async (db) => {
    await seed(db);
    await db.query(`
      insert into entities (id, type, name) values ('p:ann', 'person', 'Ann Lee');
      insert into items (id, source_id, url, title, body, published_at, triage, author_id)
        values ('x1', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', 'Bitcoin hits 200k.', now(), 'in', 'p:ann');
      insert into episodes (id, source_id, kind, url, title, published_at)
        values (1, 'x', 'x', 'https://x.com/ann/status/1', 'Ann Lee on X', now());
      insert into episode_items (episode_id, item_id) values (1, 'x1');
      insert into spans (episode_id, ord, text, char_start, char_end, said_at, person_id, item_id)
        values (1, 0, 'Bitcoin hits 200k.', 0, 18, now(), 'p:ann', 'x1');
    `);
    await claim(db, { id: 1, statement: 'Quantum computers could break Bitcoin signatures', day: 0 });
    assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, 7, 'x'), 1);
    assert.equal(await pendingEpisodeCount(db, ARGUMENTS_PROMPT, 7, 'article'), 0);

    const run: RunClaude = async () => ({ output: { none: true }, meta: meta() });
    const res = await storyStagesOnce(db, { run, since, holdForArguments: { maxAgeDays: 7 } });
    assert.equal(res.held, 1);
    assert.equal(res.stories, null);
  });
});

test('skipStaleArgsMaxAgeDays files finalized claims despite unread articles and skips only stale-prompt claims', async () => {
  await withSchema('stories_skip_stale', async (db) => {
    await seed(db);
    // Episode 1: brand-new unread article (should NOT block anything).
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values ('i1', 's-a', 'https://a.example/1', 'unread', $1, now(), 'in')`, ['x'.repeat(400)]);
    await db.query(`insert into episodes (id, source_id, kind, url, title, published_at) values (1, 's-a', 'article', 'u1', 'unread', now())`);
    await db.query(`insert into episode_items (episode_id, item_id) values (1, 'i1')`);
    await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, said_at) values (1, 0, $1, 0, 400, now())`, ['x'.repeat(400)]);

    // Episode 2: argued with an outdated prompt v1 -> its claim 2 is stale and about to be re-argued.
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values ('i2', 's-a', 'https://a.example/2', 'stale', $1, now(), 'in')`, ['y'.repeat(400)]);
    await db.query(`insert into episodes (id, source_id, kind, url, title, published_at) values (2, 's-a', 'article', 'u2', 'stale', now())`);
    await db.query(`insert into episode_items (episode_id, item_id) values (2, 'i2')`);
    await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, said_at) values (2, 0, $1, 0, 400, now())`, ['y'.repeat(400)]);
    await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (2002, 'arguments', 'v1', 'test', '', 'episode', '2')`);
    await db.query(`insert into claims (id, statement, certainty, first_said_at, call_id) values (2, 'Stale prompt claim on Bitcoin', 'likely', now(), 2002)`);
    await about(db, 2, 'cg:bitcoin');

    // Episode 3: argued with current ARGUMENTS_PROMPT -> its claim 3 is finalized.
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values ('i3', 's-a', 'https://a.example/3', 'fresh', $1, now(), 'in')`, ['z'.repeat(400)]);
    await db.query(`insert into episodes (id, source_id, kind, url, title, published_at) values (3, 's-a', 'article', 'u3', 'fresh', now())`);
    await db.query(`insert into episode_items (episode_id, item_id) values (3, 'i3')`);
    await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, said_at) values (3, 0, $1, 0, 400, now())`, ['z'.repeat(400)]);
    await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (2003, 'arguments', $1, 'test', '', 'episode', '3')`, [ARGUMENTS_PROMPT]);
    await db.query(`insert into claims (id, statement, certainty, first_said_at, call_id) values (3, 'Finalized claim on Bitcoin', 'likely', now(), 2003)`);
    await about(db, 3, 'cg:bitcoin');

    const asked: string[] = [];
    const run: RunClaude = async ({ user }) => { asked.push(/Claim (\d+)/.exec(user)![1]); return { output: { none: true }, meta: meta() }; };
    const res = await storyStagesOnce(db, { run, since, skipStaleArgsMaxAgeDays: 7 });
    assert.equal(res.held, 0);
    assert.deepEqual(asked, ['3'], 'finalized claim 3 runs immediately despite unread ep 1; stale claim 2 is skipped');
  });
});
