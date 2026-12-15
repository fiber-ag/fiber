import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool, type Db } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import type { Stance } from '../src/claim.ts';
import type { RunClaude } from '../src/llm.ts';
import { transaction } from '../src/db/pool.ts';
import { checkEvents, checkPair, loadCard, mergePair, pendingPairs, resolveOnce, undoMerge, unmerge, type ClaimCard } from '../src/pipeline/resolve.ts';

async function withDb(name: string, fn: (db: Db) => Promise<void>) {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = `${name}_test_${process.pid}`;
  await admin.query(`create schema ${schema}`);
  // public holds pg_trgm's similarity().
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-a', 'rss', 'https://a.example/feed', 1), ('s-b', 'rss', 'https://b.example/feed', 1), ('s-c', 'rss', 'https://c.example/feed', 1);
      insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('cg:solana', 'asset', 'Solana'), ('p:musk', 'person', 'Elon Musk'), ('p:x', 'person', 'Analyst X');
    `);
    await fn(db);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T10:00:00Z');
const at = (days: number) => new Date(T0 + days * DAY).toISOString();

// One arguments call, one episode per claim unless shared; evidence span carries `spanText`.
async function seedClaim(db: Db, o: { id: number; statement: string; day: number; call: number; about?: string[]; spanText?: string; source?: string; stance?: Stance; voice?: string; attribution?: 'primary' | 'reported'; speakerId?: string | null }) {
  await db.query(
    `insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values ($1::bigint, 'arguments', 'v1', 'test', '', 'episode', $1::text)
     on conflict (id) do nothing`, [o.call]);
  const ep = (await db.query(
    `insert into episodes (source_id, kind, url, title) values ($1, 'article', $2, $3) returning id`,
    [o.source ?? 's-a', `https://${o.source ?? 's-a'}.example/${o.id}`, `${o.source ?? 's-a'} story ${o.id}`])).rows[0].id;
  const text = o.spanText ?? o.statement;
  const span = (await db.query(
    `insert into spans (episode_id, ord, text, char_start, char_end, said_at) values ($1, 0, $2, 0, $3, $4) returning id`,
    [ep, text, text.length, at(o.day)])).rows[0].id;
  await db.query(
    `insert into claims (id, statement, stance, stance_entity_id, certainty, first_said_at, call_id) values ($1, $2, $3, $4, 'likely', $5, $6)`,
    [o.id, o.statement, o.stance ?? null, o.stance ? (o.about ?? ['cg:bitcoin'])[0] : null, at(o.day), o.call]);
  for (const e of o.about ?? ['cg:bitcoin']) {
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id) values ('claim', $1, 'about', 'entity', $2, $3)`, [String(o.id), e, o.call]);
  }
  await db.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, call_id) values ('claim', $1, 'evidenced_by', 'span', $2, $3, $4)`,
    [String(o.id), String(span), JSON.stringify({ quote: text.slice(0, 40), attribution: o.attribution ?? 'reported', speaker_name: o.voice ?? null, ...(o.speakerId !== undefined ? { speaker_id: o.speakerId } : {}) }), o.call]);
  if (o.voice) await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id) values ('entity', $1, 'voices', 'claim', $2, $3)`, [o.voice, String(o.id), o.call]);
  return String(span);
}

const call = (db: Db, subject: string, error: string | null) =>
  db.query(`insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id, error) values ('resolve', 'v1', 'test', '', 'pair', $1, $2)`, [subject, error]);

const PASSAGE = 'The exchange confirmed on Tuesday that withdrawals were paused for nine hours while engineers rotated hot wallet keys after an internal audit flagged an unusual signing pattern across several custody clusters.';

test('pendingPairs finds same-entity pairs within 7 days and skips same-call, linked and far-apart claims', async () => {
  await withDb('resolve_pairs', async (db) => {
    await seedClaim(db, { id: 1, call: 101, day: 0, statement: 'Elon Musk says Bitcoin remains safe for now amid quantum concerns' });
    await seedClaim(db, { id: 2, call: 102, day: 1, statement: "Elon Musk says bitcoin holders' coins are safe for now amid the quantum concerns" });
    await seedClaim(db, { id: 3, call: 103, day: 0, statement: 'CoinShares says bitcoin could trade between $60,000 and $90,000 in 2027' });
    await seedClaim(db, { id: 4, call: 103, day: 0, statement: 'CoinShares says bitcoin could trade between $60,000 and $90,000 in 2027' });
    await seedClaim(db, { id: 5, call: 105, day: 0, statement: 'Strategy will keep buying BTC every week through the downturn' });
    await seedClaim(db, { id: 6, call: 106, day: 10, statement: 'Strategy will keep buying BTC every week through the downturn' });
    await seedClaim(db, { id: 7, call: 107, day: 0, statement: 'Glassnode reports dormant miner wallets moved coins on Thursday' });
    await seedClaim(db, { id: 8, call: 108, day: 0, about: ['cg:solana'], statement: 'Glassnode reports dormant miner wallets moved coins on Thursday' });
    await seedClaim(db, { id: 9, call: 109, day: 0, statement: 'Bernstein expects ETF inflows to recover by spring' });
    await seedClaim(db, { id: 10, call: 110, day: 0, statement: 'Bernstein expects ETF inflows to recover by spring' });
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', '10', 'supports', 'claim', '9')`);
    await seedClaim(db, { id: 11, call: 111, day: 0, statement: 'Kraken paused withdrawals', spanText: PASSAGE });
    await seedClaim(db, { id: 12, call: 112, day: 2, statement: 'An exchange halted payouts during a key rotation', spanText: PASSAGE });

    assert.deepEqual(await pendingPairs(db, 'v1', null), [['1', '2'], ['11', '12']]);
    await call(db, '1:2', null);
    assert.deepEqual(await pendingPairs(db, 'v1', null), [['11', '12']], 'a resolved pair is not pending');
    for (let i = 0; i < 3; i++) await call(db, '11:12', 'boom');
    assert.deepEqual(await pendingPairs(db, 'v1', null), [], 'a pair that failed 3 times is given up');
    assert.deepEqual(await pendingPairs(db, 'v2', 1), [['1', '2']], 'a new prompt version re-checks, limited');
    assert.deepEqual(await pendingPairs(db, 'v2', null, '2'), [['11', '12']], 'since drops pairs whose newer claim was already scored');
    assert.deepEqual(await pendingPairs(db, 'v2', null, '12'), [], 'nothing past the newest claim');
  });
});

const card = (o: Partial<ClaimCard>): ClaimCard => ({
  id: '1', statement: 's', stance: null, stance_entity_id: null, certainty: 'likely', condition: null, target: null, prediction: null,
  first_said_at: new Date(T0), status: 'live', entities: [], evidence: [], ...o,
});
const price = (direction: string, value: number | null, target_time: string | null) =>
  ({ type: 'price', asset: 'cg:bitcoin', threshold: { direction, value, unit: value === null ? null : 'usd' }, target_time });

test('checkPair drops merges that break the same-claim rule', () => {
  const a = card({ id: '1' });
  const same = { verdict: 'same' as const, reason: 'r' };
  const reasons = (b: Partial<ClaimCard>, a2: Partial<ClaimCard> = {}) => checkPair(same, { ...a, ...a2 }, card({ id: '2', ...b }));
  assert.deepEqual(reasons({}), []);
  const on = (stance: Stance, stance_entity_id: string) => ({ stance, stance_entity_id });
  assert.deepEqual(checkPair({ verdict: 'different', reason: 'r' }, a, card({ id: '2', ...on('bearish', 'cg:bitcoin') })), []);
  assert.deepEqual(reasons(on('bearish', 'cg:bitcoin')), ['pair 1:2: stance differs'], 'a stance against none');
  assert.deepEqual(reasons(on('bearish', 'cg:bitcoin'), on('bullish', 'cg:bitcoin')), ['pair 1:2: stance differs'], 'value differs');
  assert.deepEqual(reasons(on('bullish', 'cg:ethereum'), on('bullish', 'cg:bitcoin')), ['pair 1:2: stance differs'], 'instrument differs');
  assert.deepEqual(reasons(on('bullish', 'cg:bitcoin'), on('bullish', 'cg:bitcoin')), []);
  assert.deepEqual(reasons({ target: 'price' }, { target: 'adoption' }), [], 'target is a label the arguments agent guesses; it does not block a merge');
  assert.deepEqual(reasons({ prediction: price('up', 100000, null) }), ['pair 1:2: only one has a prediction']);
  assert.deepEqual(reasons({ prediction: { type: 'event', resolves_if: 'x', threshold: null, target_time: null } }, { prediction: price('up', null, null) }),
    ['pair 1:2: prediction type differs']);
  assert.deepEqual(reasons({ prediction: price('down', 100000, null) }, { prediction: price('up', 100000, null) }), ['pair 1:2: direction differs']);
  assert.deepEqual(reasons({ prediction: price('up', 150000, null) }, { prediction: price('up', 100000, null) }), ['pair 1:2: threshold differs']);
  assert.deepEqual(reasons({ prediction: price('up', 100000, '2027-06-30') }, { prediction: price('up', 100000, '2027-12-31') }), ['pair 1:2: target_time differs']);
  assert.deepEqual(reasons({ prediction: price('up', 100000, '2027-12-31') }, { prediction: price('up', 100000, '2027-12-31') }), []);
  assert.deepEqual(reasons({ condition: 'if the Fed cuts' }), ['pair 1:2: only one has a condition']);
  assert.deepEqual(reasons({ condition: 'if the Fed cuts' }, { condition: 'if the ETF is approved' }), ['pair 1:2: condition differs']);
  assert.deepEqual(reasons({ condition: 'If the Fed cuts.' }, { condition: 'if the fed cuts' }), [], 'case and punctuation are not a difference');
});

test('checkPair refuses a merge across speakers', () => {
  const ev = (speaker_id: string | null, attribution: 'primary' | 'reported' = 'primary') => ({
    span_id: '1', source_id: 's-a', title: 't', said_at: new Date(T0), quote: 'q', speaker_id, speaker_name: null, attribution,
  });
  const same = { verdict: 'same' as const, reason: 'r' };
  const reReport = { verdict: 're_report' as const, reason: 'r' };
  const diff = { verdict: 'different' as const, reason: 'r' };
  const ann = card({ id: '1', evidence: [ev('p:ann')] });
  const bob = card({ id: '2', evidence: [ev('p:bob')] });

  assert.deepEqual(checkPair(same, ann, bob), ['pair 1:2: speakers differ']);
  assert.deepEqual(checkPair(reReport, ann, bob), ['pair 1:2: speakers differ']);
  assert.deepEqual(checkPair(diff, ann, bob), []);
  assert.deepEqual(checkPair(same, ann, card({ id: '2', evidence: [ev('p:ann')] })), []);
  assert.deepEqual(checkPair(same, ann, card({ id: '2', evidence: [ev('p:bob', 'reported')] })), ['pair 1:2: one side has no speaker'], 'same refuses when reported side has no primary speaker');
  assert.deepEqual(checkPair(same, ann, card({ id: '2', evidence: [ev(null)] })), ['pair 1:2: one side has no speaker'], 'same refuses when null speaker_id has no primary speaker');
  assert.deepEqual(checkPair(same, ann, card({ id: '2', evidence: [] })), ['pair 1:2: one side has no speaker'], 'same refuses when empty evidence has no primary speaker');
  assert.deepEqual(checkPair(same, card({ id: '1', evidence: [] }), bob), ['pair 1:2: one side has no speaker'], 'speakerless claim never swallows a primary speaker claim');
  assert.deepEqual(checkPair(reReport, ann, card({ id: '2', evidence: [ev('p:bob', 'reported')] })), [], 're_report allows a reported article to attach to a primary speaker');
  assert.deepEqual(checkPair(reReport, ann, card({ id: '2', evidence: [ev(null)] })), [], 're_report allows null speaker_id');
  assert.deepEqual(checkPair(reReport, ann, card({ id: '2', evidence: [] })), [], 're_report allows empty evidence');
  assert.deepEqual(checkPair(same, card({ id: '1', evidence: [ev(null)] }), card({ id: '2', evidence: [] })), [], 'two speakerless claims can still merge as same');
  assert.deepEqual(checkPair(same, card({ id: '1', evidence: [ev('p:ann'), ev('p:carol')] }), card({ id: '2', evidence: [ev('p:carol'), ev('p:bob')] })), [], 'shared primary speaker allows merge');
  assert.deepEqual(checkPair(same, card({ id: '1', evidence: [ev('p:ann'), ev('p:bob', 'reported')] }), bob), ['pair 1:2: speakers differ'], 'reported evidence does not bridge disjoint primary speakers');
});

// The fake resolve agent: a claim B from outlet B is a re-report, any other pair is the same claim.
const fake: RunClaude = async ({ user, schema }) => ({
  output: (schema as { properties: object }).properties && 'verdict' in (schema as { properties: object }).properties
    ? { verdict: user.slice(user.indexOf('Claim B')).includes('s-b') ? 're_report' : 'same', reason: 'test' }
    : { events: [] },
  meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0.01, error: null },
});

test('resolveOnce merges re-reports and independent voices, skips chains, and undoes', async () => {
  await withDb('resolve_merge', async (db) => {
    const log = console.log;
    console.log = () => {};
    try {
      const s1 = await seedClaim(db, { id: 1, call: 201, day: 0, source: 's-a', voice: 'p:musk', statement: 'Elon Musk says Bitcoin remains safe for now amid quantum concerns' });
      const s2 = await seedClaim(db, { id: 2, call: 202, day: 1, source: 's-b', voice: 'p:musk', statement: "Elon Musk says bitcoin holders' coins are safe for now amid the quantum concerns" });
      await seedClaim(db, { id: 3, call: 203, day: 2, source: 's-c', voice: 'p:x', statement: 'Analyst X says Bitcoin remains safe for now amid quantum concerns' });
      const resolveCalls = async () => (await db.query(`select subject_id from llm_calls where step = 'resolve' order by id`)).rows.map((r) => r.subject_id);

      const sum = await resolveOnce(db, { run: fake });
      assert.deepEqual({ pairs: sum.pairs, merged: sum.merged, re_reports: sum.re_reports, errors: sum.errors }, { pairs: 3, merged: 2, re_reports: 1, errors: 0 });
      assert.deepEqual(await resolveCalls(), ['1:2', '1:3'], 'pair 2:3 is skipped once 2 is merged');
      assert.deepEqual((await db.query(`select id::text, status from claims order by id`)).rows,
        [{ id: '1', status: 'live' }, { id: '2', status: 'merged' }, { id: '3', status: 'merged' }]);
      assert.deepEqual((await db.query(`select src_id, dst_id from edges where rel = 'same_as' and retracted_at is null order by src_id`)).rows,
        [{ src_id: '2', dst_id: '1' }, { src_id: '3', dst_id: '1' }]);
      assert.equal((await db.query(`select 1 from edges where rel = 'evidenced_by' and src_id = '1' and retracted_at is null`)).rowCount, 3);
      assert.deepEqual((await db.query(
        `select src_id, meta->>'merged_from' as from from edges where rel = 'voices' and dst_id = '1' and retracted_at is null order by src_id`)).rows,
        [{ src_id: 'p:musk', from: null }, { src_id: 'p:x', from: '3' }], 'an independent voice joins; a re-report adds none');
      assert.deepEqual((await db.query(`select src_id, dst_id from edges where rel = 're_report_of'`)).rows, [{ src_id: s2, dst_id: s1 }]);

      await resolveOnce(db, { run: fake });
      assert.deepEqual(await resolveCalls(), ['1:2', '1:3'], 'a second pass makes no call');

      const undo = (await db.query(`select id from llm_calls where step = 'resolve' and subject_id = '1:3'`)).rows[0].id;
      assert.equal(await undoMerge(db, String(undo)), true);
      assert.equal(await undoMerge(db, String(undo)), false, 'undo twice is a no-op');
      assert.equal((await db.query(`select status from claims where id = 3`)).rows[0].status, 'live');
      assert.equal((await db.query(`select 1 from edges where call_id = $1 and retracted_at is null`, [undo])).rowCount, 0);
      assert.equal((await db.query(`select 1 from edges where rel = 'about' and src_id = '1' and retracted_at is null`)).rowCount, 1, 'claim 1 keeps its own edges');
      await resolveOnce(db, { run: fake });
      assert.deepEqual(await resolveCalls(), ['1:2', '1:3'], 'an undone pair is not merged again');

      await seedClaim(db, { id: 4, call: 204, day: 0.5, source: 's-c', stance: 'bearish', statement: 'Elon Musk says Bitcoin remains safe for now amid quantum concerns' });
      await resolveOnce(db, { run: fake });
      assert.equal((await db.query(`select status from claims where id = 4`)).rows[0].status, 'live');
      assert.deepEqual((await db.query(`select dropped from llm_calls where step = 'resolve' and subject_id = '1:4'`)).rows[0].dropped, ['pair 1:4: stance differs']);
    } finally {
      console.log = log;
    }
  });
});

test('checkEvents drops unknown ids and bad dates', () => {
  const ref = (o: object) => ({ event_id: null, name: 'FOMC meeting', occurs_on: '2026-12-17', kind: 'scheduled' as const, ...o });
  const out = checkEvents([ref({}), ref({ event_id: '7' }), ref({ event_id: '999' }), ref({ occurs_on: null }), ref({ occurs_on: '2026-02-30' })], ['7']);
  assert.deepEqual(out.ok.map((r) => r.event_id ?? r.occurs_on), ['2026-12-17', '7']);
  assert.deepEqual(out.dropped, ['event 999 not a candidate', 'event FOMC meeting: no date', 'event FOMC meeting: bad date 2026-02-30']);
});

test('the events pass links claims to one shared event', async () => {
  await withDb('resolve_events', async (db) => {
    const log = console.log;
    console.log = () => {};
    try {
      await seedClaim(db, { id: 1, call: 301, day: 0, statement: 'Powell says the Fed will cut rates at the December FOMC meeting' });
      await seedClaim(db, { id: 2, call: 302, day: 0, about: ['cg:solana'], statement: 'Traders expect a quarter-point cut at the fomc meeting next week' });
      await seedClaim(db, { id: 3, call: 303, day: 0, about: ['p:musk'], statement: 'Musk says SpaceX will list in June' });
      const byClaim: Record<string, object[]> = {
        1: [{ event_id: null, name: 'FOMC meeting', occurs_on: '2026-12-17', kind: 'scheduled' }],
        2: [{ event_id: null, name: 'fomc meeting', occurs_on: '2026-12-17', kind: 'scheduled' }],
        3: [{ event_id: '999', name: 'SpaceX listing', occurs_on: null, kind: 'scheduled' }],
      };
      const run: RunClaude = async ({ user }) => ({
        output: { events: byClaim[/Claim (\d+)/.exec(user)![1]] },
        meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0.001, error: null },
      });
      const sum = await resolveOnce(db, { run });
      assert.deepEqual({ refers: sum.refers, events: sum.events, calls: sum.calls, errors: sum.errors }, { refers: 2, events: 1, calls: 3, errors: 0 });
      assert.deepEqual((await db.query(`select name, occurs_on::text, kind from events`)).rows, [{ name: 'FOMC meeting', occurs_on: '2026-12-17', kind: 'scheduled' }]);
      assert.deepEqual((await db.query(`select src_id from edges where rel = 'refers_to' and dst_kind = 'event' order by src_id`)).rows.map((r) => r.src_id), ['1', '2']);
      assert.deepEqual((await db.query(`select dropped from llm_calls where step = 'events' and subject_id = '3'`)).rows[0].dropped, ['event 999 not a candidate']);
      assert.equal((await resolveOnce(db, { run })).calls, 0, 'each claim is read once');
    } finally {
      console.log = log;
    }
  });
});

test('a merge into a claim that is later retracted is undone so its sources resolve again', async () => {
  await withDb('resolve_stranded', async (db) => {
    const log = console.log;
    console.log = () => {};
    try {
      await seedClaim(db, { id: 1, call: 401, day: 0, source: 's-a', statement: 'Elon Musk says Bitcoin remains safe for now amid quantum concerns' });
      await seedClaim(db, { id: 2, call: 402, day: 1, source: 's-b', statement: "Elon Musk says bitcoin holders' coins are safe for now amid the quantum concerns" });
      await resolveOnce(db, { run: fake });
      assert.equal((await db.query(`select status from claims where id = 2`)).rows[0].status, 'merged');
      await db.query(`update claims set status = 'retracted' where id = 1`);
      await resolveOnce(db, { run: fake });
      assert.equal((await db.query(`select status from claims where id = 2`)).rows[0].status, 'live');
      assert.equal((await db.query(`select 1 from edges where rel = 'same_as' and retracted_at is null`)).rowCount, 0);
    } finally {
      console.log = log;
    }
  });
});

test('an undone merge does not revive a claim whose own source was re-read since', async () => {
  await withDb('resolve_superseded', async (db) => {
    const log = console.log;
    console.log = () => {};
    try {
      await seedClaim(db, { id: 1, call: 401, day: 0, source: 's-a', statement: 'Elon Musk says Bitcoin remains safe for now amid quantum concerns' });
      await seedClaim(db, { id: 2, call: 402, day: 1, source: 's-b', statement: "Elon Musk says bitcoin holders' coins are safe for now amid the quantum concerns" });
      await resolveOnce(db, { run: fake });
      // Claim 2's article is re-read under a new prompt that files nothing, then claim 1's article is too.
      await db.query(`insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (902, 'arguments', 'v4', 'test', '', 'episode', '402')`);
      await db.query(`update claims set status = 'retracted' where id = 1`);
      await resolveOnce(db, { run: fake });
      assert.equal((await db.query(`select status from claims where id = 2`)).rows[0].status, 'retracted');
      assert.equal((await db.query(`select 1 from edges where rel = 'same_as' and retracted_at is null`)).rowCount, 0);
    } finally {
      console.log = log;
    }
  });
});

test('a chain of merges keeps independent voices, marks only relayed spans, and undoes cleanly', async () => {
  await withDb('resolve_chain', async (db) => {
    const log = console.log;
    console.log = () => {};
    try {
      // 3 is first (survivor), 1 relays it from outlet B, 2 is an independent analyst who first merges into 1.
      const sS = await seedClaim(db, { id: 3, call: 503, day: 0, source: 's-a', voice: 'p:musk', statement: 'Elon Musk says Bitcoin remains safe for now amid quantum concerns' });
      const sL = await seedClaim(db, { id: 1, call: 501, day: 1, source: 's-b', statement: "Elon Musk says bitcoin holders' coins are safe for now amid the quantum concerns" });
      await seedClaim(db, { id: 2, call: 502, day: 2, source: 's-c', voice: 'p:x', statement: 'Analyst X says Bitcoin remains safe for now amid quantum concerns' });
      await resolveOnce(db, { run: fake });
      assert.deepEqual((await db.query(`select id::text, status from claims order by id`)).rows,
        [{ id: '1', status: 'merged' }, { id: '2', status: 'merged' }, { id: '3', status: 'live' }]);
      assert.deepEqual((await db.query(`select src_id from edges where rel = 'voices' and dst_id = '3' and retracted_at is null order by src_id`)).rows.map((r) => r.src_id),
        ['p:musk', 'p:x'], 'the analyst voice survives a re-report merge further up the chain');
      assert.deepEqual((await db.query(`select src_id, dst_id from edges where rel = 're_report_of' and retracted_at is null`)).rows, [{ src_id: sL, dst_id: sS }],
        "only the relaying claim's own span is a re-report");
      const first = (await db.query(`select id from llm_calls where step = 'resolve' and subject_id = '1:2'`)).rows[0].id;
      assert.equal(await undoMerge(db, String(first)), true);
      assert.equal((await db.query(`select status from claims where id = 2`)).rows[0].status, 'live');
      assert.equal((await db.query(`select 1 from edges where src_kind = 'claim' and src_id = '3' and meta->>'merged_from' = '2' and retracted_at is null`)).rowCount, 0,
        'undo also retracts what a later merge carried on');
      assert.equal((await db.query(`select 1 from edges where rel = 'voices' and src_id = 'p:x' and dst_id = '3' and retracted_at is null`)).rowCount, 0);
    } finally {
      console.log = log;
    }
  });
});

test('the events pass offers events created earlier in the same pass, by date as well as name', async () => {
  await withDb('resolve_events_words', async (db) => {
    const log = console.log;
    console.log = () => {};
    try {
      await seedClaim(db, { id: 1, call: 601, day: 0, statement: 'Powell says the Fed will cut rates at the December FOMC meeting' });
      await seedClaim(db, { id: 2, call: 602, day: 0, about: ['cg:solana'], statement: "Traders price a quarter-point cut at Powell's December decision" });
      const run: RunClaude = async ({ user }) => {
        const known = /^- (\d+) \|/m.exec(user);
        const ref = known ? { event_id: known[1], name: 'x', occurs_on: null, kind: 'scheduled' }
          : { event_id: null, name: user.includes('Claim 1') ? 'FOMC meeting' : 'Fed rate decision', occurs_on: '2026-12-17', kind: 'scheduled' };
        return { output: { events: [ref] }, meta: { model: 'test', duration_ms: 1, usage: null, cost_usd: 0, error: null } };
      };
      await resolveOnce(db, { run });
      assert.equal((await db.query(`select 1 from events`)).rowCount, 1);
      assert.equal((await db.query(`select 1 from edges where rel = 'refers_to' and retracted_at is null`)).rowCount, 2);
    } finally {
      console.log = log;
    }
  });
});

const mergeCall = (db: Db) => db.query(`insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id) values ('clean', 'v1', 'test', '', 'claim', '1') returning id::text`).then((r) => r.rows[0].id as string);

test('mergePair returns the edges it added', async () => {
  await withDb('resolve_merge_ids', async (db) => {
    await seedClaim(db, { id: 1, call: 101, day: 0, statement: 'a', voice: 'p:musk' });
    await seedClaim(db, { id: 2, call: 102, day: 0, statement: 'b', voice: 'p:x' });
    const x = await mergeCall(db);
    const ids = await transaction(db, async (tx) => mergePair(tx, x, (await loadCard(tx, '1'))!, (await loadCard(tx, '2'))!, 'same'));
    const active = (await db.query(`select id::text from edges where call_id = $1 and retracted_at is null order by id`, [x])).rows.map((r) => r.id);
    assert.ok(ids.length >= 3);
    assert.deepEqual([...ids].sort(), [...active].sort());
  });
});

test('a re-report names the person only when the survivor has none', async () => {
  await withDb('resolve_rereport_voice', async (db) => {
    await db.query(`insert into entities (id, type, name) values ('o:acme', 'org', 'Acme')`);
    await seedClaim(db, { id: 1, call: 101, day: 0, statement: "Acme's CEO says Bitcoin is safe" });
    await seedClaim(db, { id: 2, call: 102, day: 1, statement: 'Elon Musk says Bitcoin is safe', voice: 'p:musk', speakerId: 'p:musk' });
    await seedClaim(db, { id: 3, call: 103, day: 0, statement: "Acme's CEO says Solana is safe", voice: 'o:acme' });
    await seedClaim(db, { id: 4, call: 104, day: 1, statement: 'Elon Musk says Solana is safe', voice: 'p:musk', speakerId: 'p:musk' });
    await seedClaim(db, { id: 5, call: 105, day: 0, statement: 'Analyst X says Bitcoin is safe', voice: 'p:x' });
    await seedClaim(db, { id: 6, call: 106, day: 1, statement: 'Elon Musk says Bitcoin is safe', voice: 'p:musk', speakerId: 'p:musk' });
    await seedClaim(db, { id: 7, call: 107, day: 0, statement: 'Acme says Bitcoin is safe' });
    await seedClaim(db, { id: 8, call: 108, day: 1, statement: 'Acme says Bitcoin is safe, an anchor reads', voice: 'p:x', speakerId: 'p:x', attribution: 'primary' });
    const x = await mergeCall(db);
    await transaction(db, async (tx) => {
      for (const [a, b] of [['1', '2'], ['3', '4'], ['5', '6'], ['7', '8']]) await mergePair(tx, x, (await loadCard(tx, a))!, (await loadCard(tx, b))!, 're_report');
    });
    const voices = async (id: string) => (await db.query(
      `select src_id from edges where rel = 'voices' and dst_id = $1 and retracted_at is null order by src_id`, [id])).rows.map((r) => r.src_id);
    assert.deepEqual(await voices('1'), ['p:musk'], 'an unnamed speaker gets the person the re-report names');
    assert.deepEqual(await voices('3'), ['o:acme', 'p:musk'], 'an org speaker gets the person too');
    assert.deepEqual(await voices('5'), ['p:x'], 'a named person is not joined by a second');
    assert.deepEqual(await voices('7'), [], 'whoever relays it in their own words is not the speaker');

    const edge = (await db.query(`select id::text from edges where rel = 'same_as' and src_id = '2'`)).rows[0].id;
    await transaction(db, (tx) => unmerge(tx, edge));
    assert.deepEqual(await voices('1'), [], 'undo takes the voice back');
  });
});

test('unmerge undoes one merge of a call that made two', async () => {
  await withDb('resolve_unmerge', async (db) => {
    for (const [id, call] of [[1, 101], [2, 102], [3, 103], [4, 104]]) await seedClaim(db, { id, call, day: 0, statement: `s${id}` });
    const x = await mergeCall(db);
    await transaction(db, async (tx) => {
      await mergePair(tx, x, (await loadCard(tx, '1'))!, (await loadCard(tx, '2'))!, 'same');
      await mergePair(tx, x, (await loadCard(tx, '3'))!, (await loadCard(tx, '4'))!, 'same');
    });
    const edge = (await db.query(`select id::text from edges where rel = 'same_as' and src_id = '2'`)).rows[0].id;
    assert.equal(await transaction(db, (tx) => unmerge(tx, edge)), '2');
    const status = async (id: string) => (await db.query('select status from claims where id = $1', [id])).rows[0].status;
    assert.equal(await status('2'), 'live');
    assert.equal(await status('4'), 'merged');
    assert.equal((await db.query(`select count(*)::int n from edges where meta->>'merged_from' = '2' and retracted_at is null`)).rows[0].n, 0);
    assert.ok((await db.query(`select count(*)::int n from edges where meta->>'merged_from' = '4' and retracted_at is null`)).rows[0].n > 0);
    assert.equal(await transaction(db, (tx) => unmerge(tx, edge)), null, 'already undone');
  });
});

test('claim merge keeps one story', async () => {
  await withDb('resolve_story', async (db) => {
    await seedClaim(db, { id: 1, call: 101, day: 0, statement: 'a' });
    await seedClaim(db, { id: 2, call: 102, day: 0, statement: 'b' });
    await seedClaim(db, { id: 3, call: 103, day: 0, statement: 'c' });
    await seedClaim(db, { id: 4, call: 104, day: 0, statement: 'd' });
    const [s1, s2] = (await db.query(`insert into stories (title, opened_at, last_claim_at) values ('S1', now(), now()), ('S2', now(), now()) returning id::text`)).rows.map((r) => r.id);
    const file = (claim: string, story: string) => db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', $1, 'in_story', 'story', $2)`, [claim, story]);
    await file('1', s1); await file('2', s2); await file('4', s2);
    const x = await mergeCall(db);
    await transaction(db, async (tx) => {
      await mergePair(tx, x, (await loadCard(tx, '1'))!, (await loadCard(tx, '2'))!, 'same');
      await mergePair(tx, x, (await loadCard(tx, '3'))!, (await loadCard(tx, '4'))!, 'same');
    });
    const stories = async (id: string) => (await db.query(`select dst_id from edges where rel = 'in_story' and src_id = $1 and retracted_at is null`, [id])).rows.map((r) => r.dst_id);
    assert.deepEqual(await stories('1'), [s1]);
    assert.deepEqual(await stories('3'), [s2], 'the survivor gains the loser story when it has none');
  });
});

test('loadCard reads speaker_id and resolveOnce keeps distinct primary speakers separate', async () => {
  await withDb('resolve_speakers', async (db) => {
    const log = console.log;
    console.log = () => {};
    try {
      await seedClaim(db, { id: 1, call: 701, day: 0, source: 's-a', attribution: 'primary', speakerId: 'p:musk', statement: 'Bitcoin will hit $200,000 before December' });
      await seedClaim(db, { id: 2, call: 702, day: 1, source: 's-c', attribution: 'primary', speakerId: 'p:x', statement: 'Bitcoin will hit $200,000 before December' });
      const c1 = await loadCard(db, '1');
      assert.equal(c1?.evidence[0].speaker_id, 'p:musk');

      const sum = await resolveOnce(db, { run: fake });
      assert.equal(sum.merged, 0);
      assert.deepEqual((await db.query(`select id::text, status from claims order by id`)).rows,
        [{ id: '1', status: 'live' }, { id: '2', status: 'live' }]);
      assert.deepEqual((await db.query(`select dropped from llm_calls where step = 'resolve' and subject_id = '1:2'`)).rows[0].dropped,
        ['pair 1:2: speakers differ']);
    } finally {
      console.log = log;
    }
  });
});
