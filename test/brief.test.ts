import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import type { RunClaude } from '../src/llm.ts';
import { briefsOnce, checkBrief, numbersIn, type Brief, type BriefClaim } from '../src/pipeline/brief.ts';
import { meta, withSchema } from './schema.ts';

const bc = (id: string, statement: string, quote = ''): BriefClaim =>
  ({ id, statement, quote, speaker: null, stance: null, source_id: 's-a', first_said_at: new Date('2026-12-01T10:00:00Z') });
const claims = [bc('1', 'Bitcoin is down 17.94% this month', 'down 17.94%'), bc('2', 'Strategy bought 1,200 BTC for $48,000 each')];
const brief = (over: Partial<Brief> = {}): Brief => ({
  headline: 'Bitcoin slides as Strategy keeps buying', timeline: [{ date: '2026-12-01', text: 'Bitcoin fell 17.94%', claims: ['1'] }],
  views: [{ stance: 'bullish', text: 'Strategy bought 1200 BTC', claims: ['2'] }], open_questions: [], ...over,
});

test('numbersIn strips commas and trailing dots', () => {
  assert.deepEqual(numbersIn('Paid $48,000 for 17.94% of 3. Then 1,200.'), ['48000', '17.94', '3', '1200']);
});

test('checkBrief accepts a fully cited brief', () => {
  assert.deepEqual(checkBrief(brief(), claims), []);
});

test('checkBrief rejects a claim id outside the story', () => {
  assert.deepEqual(checkBrief(brief({ timeline: [{ date: '2026-12-01', text: 'Bitcoin fell', claims: ['999'] }] }), claims), ['timeline 0 cites 999, not in story']);
});

test('checkBrief rejects an uncited item', () => {
  assert.deepEqual(checkBrief(brief({ open_questions: [{ text: 'Will it recover?', claims: [] }] }), claims), ['open_questions 0 cites no claims']);
});

test('checkBrief rejects a number not in cited claims', () => {
  const r = checkBrief(brief({ timeline: [{ date: '2026-12-01', text: 'Bitcoin fell 20%', claims: ['1'] }] }), claims);
  assert.equal(r.length, 1);
  assert.match(r[0], /\b20\b/);
});

test('checkBrief rejects a number that is only in another claim', () => {
  assert.equal(checkBrief(brief({ timeline: [{ date: '2026-12-01', text: 'Bitcoin fell 1200', claims: ['1'] }] }), claims).length, 1);
});

test('checkBrief rejects rounded numbers', () => {
  const r = checkBrief(brief({ timeline: [{ date: '2026-12-01', text: 'Bitcoin fell 17.9%', claims: ['1'] }] }), claims);
  assert.match(r[0], /17\.9\b/);
});

const tl = (text: string, claimIds = ['1'], date = '2026-12-01') => brief({ timeline: [{ date, text, claims: claimIds }], views: [] });

test('"one" is prose, not a number', () => {
  assert.deepEqual(numbersIn('One of the largest holders sold two of its wallets'), ['two']);
  assert.deepEqual(checkBrief(tl('Bitcoin fell 17.94% in one of its worst months'), claims), []);
});

test('checkBrief rejects number words that are not in the claims', () => {
  assert.match(checkBrief(tl('Bitcoin fell twenty percent'), claims)[0], /twenty/);
});

test('checkBrief rejects a leading-dot decimal against an integer', () => {
  const five = [bc('1', 'Bitcoin fell 5% today')];
  assert.deepEqual(numbersIn('up .5% and 1.5%'), ['0.5', '1.5']);
  assert.match(checkBrief(tl('Bitcoin fell .5%'), five)[0], /0\.5/);
  assert.deepEqual(checkBrief(tl('Bitcoin fell 5%'), five), []);
});

test('checkBrief accepts a number word the claim uses', () => {
  const half = [bc('1', 'Bitcoin lost half its value')];
  assert.deepEqual(checkBrief(tl('Bitcoin lost Half of its value'), half), []);
  assert.match(checkBrief(tl('Bitcoin lost double its value'), half)[0], /double/);
});

test('checkBrief rejects an impossible date', () => {
  assert.match(checkBrief(tl('Bitcoin fell 17.94%', ['1'], '2026-13-01'), claims)[0], /timeline 0 date 2026-13-01/);
  assert.equal(checkBrief(tl('Bitcoin fell 17.94%', ['1'], '2026-12-1'), claims).length, 1);
});

test('checkBrief rejects a date after the cited claims', () => {
  assert.match(checkBrief(tl('Bitcoin fell 17.94%', ['1'], '2026-12-02'), claims)[0], /after its cited claims/);
  assert.deepEqual(checkBrief(tl('Bitcoin fell 17.94%', ['1'], '2026-12-01'), claims), []);
});

test('checkBrief checks the headline against all claims', () => {
  assert.deepEqual(checkBrief(brief({ headline: 'Bitcoin down 17.94% as Strategy pays $48,000' }), claims), []);
  assert.match(checkBrief(brief({ question: 'Did Bitcoin fall 25%?' }), claims)[0], /question states 25/);
  assert.match(checkBrief(brief({ headline: 'Bitcoin down 25%' }), claims)[0], /headline.*\b25\b/);
  assert.match(checkBrief(brief({ title: 'Bitcoin down 25%' }), claims)[0], /title states 25/);
});

async function seed(db: Db, n: number) {
  await db.query(`insert into sources (id, kind, url, tier) values ('s-a', 'rss', 'https://a.example/feed', 1)`);
  await db.query(`insert into stories (id, title, opened_at, last_claim_at) values (1, 'Bitcoin slide', now(), now())`);
  await addClaims(db, 1, n);
}

async function addClaims(db: Db, from: number, n: number) {
  for (let id = from; id < from + n; id++) {
    await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values ($1::bigint, 'arguments', 'v1', 'test', '', 'episode', $1::text) on conflict (id) do nothing`, [1000 + id]);
    await db.query(`insert into claims (id, statement, certainty, first_said_at, call_id) values ($1::bigint, $2, 'likely', now(), $1::bigint + 1000)`, [id, `Bitcoin is down ${id}% today`]);
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', $1, 'in_story', 'story', '1')`, [String(id)]);
  }
}

const writes = (out: object, seen: string[] = []): RunClaude => async ({ user }) => { seen.push(user); return { output: out, meta: meta(0.01) }; };
const good = { title: 'Bitcoin slides', question: 'What happened to Bitcoin?', headline: 'Bitcoin slides', timeline: [{ date: '2026-12-01', text: 'Bitcoin is down 1%', claims: ['1'] }], views: [], open_questions: [] };

test('briefsOnce stores a passing brief and skips a failing one', async () => {
  await withSchema('brief_store', async (db) => {
    await seed(db, 3);
    const seen: string[] = [];
    const sum = await briefsOnce(db, { run: writes(good, seen) });
    assert.deepEqual([sum.calls, sum.written, sum.rejected], [1, 1, 0]);
    assert.match(seen[0], /Bitcoin is down 2% today/);
    const row = (await db.query(`select version, claim_count, body from story_briefs`)).rows;
    assert.deepEqual([row.length, row[0].version, row[0].claim_count, row[0].body.headline], [1, 1, 3, 'Bitcoin slides']);

    await addClaims(db, 4, 6);
    const bad = { ...good, headline: 'Bitcoin down 99%' };
    const sum2 = await briefsOnce(db, { run: writes(bad) });
    assert.deepEqual([sum2.calls, sum2.written, sum2.rejected], [1, 0, 1]);
    assert.equal((await db.query(`select count(*)::int n from story_briefs`)).rows[0].n, 1);
    const call = (await db.query(`select error from llm_calls where step = 'story-brief' and error is not null`)).rows[0];
    assert.match(call.error, /headline states 99/);

    const fixed = await briefsOnce(db, { run: writes(good) });
    assert.equal(fixed.written, 1);
    assert.deepEqual((await db.query(`select version, claim_count from story_briefs order by version`)).rows, [{ version: 1, claim_count: 3 }, { version: 2, claim_count: 9 }]);
  });
});

test('briefsOnce waits for 6 new claims before rewriting', async () => {
  await withSchema('brief_wait', async (db) => {
    await seed(db, 4);
    await briefsOnce(db, { run: writes(good) });
    await addClaims(db, 5, 5);
    assert.equal((await briefsOnce(db, { run: writes(good) })).calls, 0);
    await addClaims(db, 10, 1);
    assert.equal((await briefsOnce(db, { run: writes(good) })).calls, 1);
  });
});

test('briefsOnce gives up on a grown story after repeated failures', async () => {
  await withSchema('brief_retry', async (db) => {
    await seed(db, 3);
    const bad = { ...good, headline: 'Bitcoin down 99%' };
    for (let i = 0; i < 5; i++) await briefsOnce(db, { run: writes(bad) });
    assert.equal((await db.query(`select count(*)::int n from llm_calls where step = 'story-brief'`)).rows[0].n, 3);
  });
});

test('briefsOnce waits for 3 live claims before a first brief', async () => {
  await withSchema('brief_first', async (db) => {
    await seed(db, 2);
    assert.equal((await briefsOnce(db, { run: writes(good) })).calls, 0);
    await addClaims(db, 3, 1);
    assert.equal((await briefsOnce(db, { run: writes(good) })).calls, 1);
  });
});

test('a view point is kept only when the view text contains it', async () => {
  await withSchema('brief_point', async (db) => {
    await seed(db, 3);
    const views = [
      { stance: 'bearish', text: 'Analyst says bitcoin keeps sliding', point: 'bitcoin keeps sliding', claims: ['1'] },
      { stance: 'neutral', text: 'Trader says wait and see', point: 'a crash is coming', claims: ['2'] },
    ];
    await briefsOnce(db, { run: writes({ ...good, views }) });
    const body = (await db.query(`select body from story_briefs`)).rows[0].body;
    assert.deepEqual(body.views.map((v: { point?: string }) => v.point ?? null), ['bitcoin keeps sliding', null]);
  });
});

test('an open story whose brief came from an older prompt is rewritten once', async () => {
  await withSchema('brief_upgrade', async (db) => {
    await seed(db, 3);
    await briefsOnce(db, { run: writes(good) });
    await db.query(`update llm_calls set prompt_version = 'v1' where step = 'story-brief'`);
    assert.equal((await briefsOnce(db, { run: writes(good) })).written, 1);
    assert.equal((await briefsOnce(db, { run: writes(good) })).calls, 0);
  });
});

test('a brief renames its story to the brief title', async () => {
  await withSchema('brief_title', async (db) => {
    await seed(db, 3);
    await briefsOnce(db, { run: writes({ ...good, title: 'Bitcoin keeps falling.' }) });
    assert.equal((await db.query(`select title from stories where id = 1`)).rows[0].title, 'Bitcoin keeps falling');
    await addClaims(db, 4, 6);
    assert.equal((await briefsOnce(db, { run: writes({ ...good, title: '' }) })).rejected, 1);
    assert.equal((await db.query(`select title from stories where id = 1`)).rows[0].title, 'Bitcoin keeps falling', 'a rejected brief keeps the name');
  });
});
