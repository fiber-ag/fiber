import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from '../src/db/pool.ts';
import { addAlias } from '../src/identity.ts';
import type { ClaudeRequest, RunClaude } from '../src/llm.ts';
import { checkEdit, cleanOnce, decideProposal, pendingCases, CLEAN_PROMPT, type ClaimCase, type EntityCase, type ProposedEdit } from '../src/pipeline/clean.ts';
import { pipelineOnce } from '../src/pipeline/run.ts';
import { ARTICLE_SQL, GOOD_DRAFT, meta, withSchema } from './schema.ts';

const human = { actor: 'human:test', reason: 'checked the spelling' };
const answer = (output: object): RunClaude => async () => ({ output, meta: meta() });

// c1 (about t:rates) and c2 (about cg:solana and t:rates) from one article; c2's review failed on entities. Two speaker-made
// look-alike people make an entities case; two registry assets with one name do not.
async function seed(db: Db) {
  await db.query(ARTICLE_SQL);
  await pipelineOnce(db, { run: answer(GOOD_DRAFT), streams: false });
  await db.query(`
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) select 'claim', id::text, 'about', 'entity', 't:rates' from claims where statement = 'c2';
    insert into memories (agent_id, scope_kind, scope_id, body, example, origin)
      select 'arguments', 'entity', 'cg:solana', 'On "c2": rates is not its subject',
             jsonb_build_object('call_id', call_id::text, 'key', 'c2', 'statement', 'c2', 'failed', '["entities"]'::jsonb, 'note', 'Rates is not the subject.'), 'review'
      from claims where statement = 'c2';
    insert into entities (id, type, name, meta) values ('p:parmi-olson', 'person', 'Parmi Olson', '{"origin":"speaker"}'), ('p:parmy-olson', 'person', 'Parmy Olson', '{}'),
      ('cg:spacex-a', 'asset', 'SpaceX', '{}'), ('cg:spacex-b', 'asset', 'SpaceX', '{}');
  `);
}
const claimId = async (db: Db, statement: string) => (await db.query(`select id::text from claims where statement = $1 and status = 'live'`, [statement])).rows[0].id as string;
const aboutEdge = async (db: Db, claim: string, entity: string) =>
  (await db.query(`select id::text from edges where rel = 'about' and src_id = $1 and dst_id = $2 and retracted_at is null`, [claim, entity])).rows[0].id as string;
const edit = (e: Partial<ProposedEdit> & { edit: ProposedEdit['edit'] }): ProposedEdit =>
  ({ edge_id: null, claim_id: null, span_id: null, entity_id: null, to: null, label: null, name: null, reason: 'because', ...e });
// The clean agent answers by case kind; the arguments agent (re-extraction) gets the same draft again.
const stub = (claim: object[], entities: object[] = []): RunClaude => async (req: ClaudeRequest) => ({
  output: req.user.startsWith('Case: claim') ? { edits: claim } : req.user.startsWith('Case: entities') ? { edits: entities } : GOOD_DRAFT,
  meta: meta(),
});

test('pendingCases finds failing claims and agent-made look-alikes, not registry twins', () => withSchema('clean_cases', async (db) => {
  await seed(db);
  const cases = await pendingCases(db, CLEAN_PROMPT, 10);
  assert.deepEqual(cases.map((c) => c.kind), ['claim', 'entities']);
  const c = cases[0] as ClaimCase;
  assert.equal(c.card.statement, 'c2');
  assert.deepEqual(c.failed, ['entities']);
  assert.deepEqual(c.edges.filter((e) => e.rel === 'about').map((e) => e.other).sort(), ['entity:cg:solana', 'entity:t:rates']);
  const p = cases[1] as EntityCase;
  assert.deepEqual([p.a.id, p.b.id], ['p:parmi-olson', 'p:parmy-olson']);
  await addAlias(db, 'p:parmi-olson', 'p:parmy-olson', human);
  assert.deepEqual((await pendingCases(db, CLEAN_PROMPT, 10)).map((x) => x.kind), ['claim']);
}));

test('checkEdit drops edits outside the case or the rules', () => withSchema('clean_check', async (db) => {
  await seed(db);
  const [c, p] = (await pendingCases(db, CLEAN_PROMPT, 10)) as [ClaimCase, EntityCase];
  const c1 = await claimId(db, 'c1');
  const rates = await aboutEdge(db, c.card.id, 't:rates');
  const solana = await aboutEdge(db, c.card.id, 'cg:solana');
  assert.deepEqual(checkEdit(c, edit({ edit: 'retract_edge', edge_id: rates })), []);
  assert.deepEqual(checkEdit(c, edit({ edit: 'retract_edge', edge_id: await aboutEdge(db, c1, 't:rates') })), ['retract_edge: edge not in case']);
  assert.deepEqual(checkEdit({ ...c, edges: c.edges.filter((e) => e.id !== rates) }, edit({ edit: 'retract_edge', edge_id: solana })), ['retract_edge: last about of the claim']);
  assert.deepEqual(checkEdit({ ...c, failed: ['target'] }, edit({ edit: 'retract_edge', edge_id: rates })), ['retract_edge: about retracted but entities did not fail']);
  assert.deepEqual(checkEdit({ ...c, card: { ...c.card, stance: 'bullish', stance_entity_id: 'cg:solana' } }, edit({ edit: 'retract_edge', edge_id: solana })),
    ['retract_edge: cannot retract stance entity']);
  assert.deepEqual(checkEdit(c, edit({ edit: 'merge_claims', claim_id: c1 })), ['merge_claims: claim not in case']);
  assert.match(checkEdit(c, edit({ edit: 'mark_span_noise', span_id: c.spans[0].id, label: 'conversation' }))[0], /mark_span_noise: .*conversation/);
  assert.deepEqual(checkEdit(c, edit({ edit: 'reextract_claim' })), []);
  assert.deepEqual(checkEdit(c, edit({ edit: 'add_alias', entity_id: 'p:parmi-olson', to: 'p:parmy-olson' })), ['add_alias: not an edit for a claim case']);
  assert.deepEqual(checkEdit(p, edit({ edit: 'add_alias', entity_id: 'p:parmi-olson', to: 'p:powell' })), ['add_alias: entity not in case']);
  assert.deepEqual(checkEdit(p, edit({ edit: 'add_alias', entity_id: 'p:parmi-olson', to: 'p:parmy-olson' })), []);
  assert.deepEqual(checkEdit(p, edit({ edit: 'rename_entity', entity_id: 'p:parmi-olson', name: 'P' })), ['rename_entity: a name is 2 to 80 characters']);
}));

test('cleanOnce applies auto edits, holds identity edits for a person, and stores drops', () => withSchema('clean_once', async (db) => {
  await seed(db);
  const c2 = await claimId(db, 'c2');
  const good = await aboutEdge(db, c2, 't:rates');
  const foreign = await aboutEdge(db, await claimId(db, 'c1'), 't:rates');
  const s = await cleanOnce(db, {
    run: stub([edit({ edit: 'retract_edge', edge_id: good }), edit({ edit: 'retract_edge', edge_id: foreign }), edit({ edit: 'reextract_claim' })],
      [edit({ edit: 'add_alias', entity_id: 'p:parmi-olson', to: 'p:parmy-olson' })]),
  });
  assert.deepEqual({ cases: s.cases, calls: s.calls, proposed: s.proposed, applied: s.applied, pending: s.pending, dropped: s.dropped },
    { cases: 2, calls: 2, proposed: 4, applied: 2, pending: 1, dropped: 1 });
  assert.deepEqual((await db.query('select edit, status, dropped from proposals order by id')).rows, [
    { edit: 'retract_edge', status: 'applied', dropped: [] },
    { edit: 'retract_edge', status: 'dropped', dropped: ['retract_edge: edge not in case'] },
    { edit: 'reextract_claim', status: 'applied', dropped: [] },
    { edit: 'add_alias', status: 'pending', dropped: [] },
  ]);
  assert.deepEqual((await db.query(`select edit, actor, call_id is not null as called from revisions order by id`)).rows,
    [{ edit: 'retract_edge', actor: 'clean', called: true }, { edit: 'reextract_claim', actor: 'clean', called: true }]);
  assert.equal(s.reextract.calls, 1, 'the flagged claim was re-read in the same run');
  assert.equal((await db.query(`select status from claims where id = $1`, [c2])).rows[0].status, 'retracted');
  assert.equal((await db.query(`select count(*)::int n from edges where rel = 'alias_of'`)).rows[0].n, 0, 'the alias waits for a person');

  const pending = (await db.query(`select id::text from proposals where status = 'pending'`)).rows[0].id;
  assert.deepEqual(await decideProposal(db, pending, 'approve', human), { status: 'applied', reasons: [] });
  assert.equal((await db.query(`select count(*)::int n from edges where rel = 'alias_of' and retracted_at is null`)).rows[0].n, 1);
  assert.deepEqual((await db.query(`select p.status, r.actor, r.call_id is not null as called from proposals p join revisions r on r.id = p.revision_id where p.id = $1`, [pending])).rows,
    [{ status: 'applied', actor: 'human:test', called: true }]);
  await assert.rejects(decideProposal(db, pending, 'reject', human), /not pending/);
  assert.equal((await cleanOnce(db, { run: stub([]) })).cases, 0, 'a re-run makes no call');
}));

test('two edits on one claim each apply against fresh state', () => withSchema('clean_two', async (db) => {
  await seed(db);
  const c2 = await claimId(db, 'c2');
  await db.query(`
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values (900, 'arguments', 'v4', 't', '', 'episode', '900');
    insert into claims (id, statement, stance, certainty, first_said_at, call_id) values (900, 'c2', null, 'likely', '2026-12-01T11:00:00Z', 900);
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', '900', 'about', 'entity', 'cg:solana');
  `);
  const s = await cleanOnce(db, { run: stub([edit({ edit: 'merge_claims', claim_id: '900' }), edit({ edit: 'retract_edge', edge_id: await aboutEdge(db, c2, 't:rates') })]) });
  assert.equal(s.applied, 2);
  assert.deepEqual((await db.query(`select edit, status, revision_id is not null as revised from proposals order by id`)).rows,
    [{ edit: 'merge_claims', status: 'applied', revised: true }, { edit: 'retract_edge', status: 'applied', revised: true }]);
  assert.equal((await db.query(`select status from claims where id = 900`)).rows[0].status, 'merged');
}));

test('an approved alias that no longer fits is dropped', () => withSchema('clean_stale', async (db) => {
  await seed(db);
  await cleanOnce(db, { run: stub([], [edit({ edit: 'add_alias', entity_id: 'p:parmi-olson', to: 'p:parmy-olson' })]) });
  await addAlias(db, 'p:parmi-olson', 'p:x', { ...human, name: 'X' });
  const n = (await db.query('select count(*)::int n from revisions')).rows[0].n;
  const pending = (await db.query(`select id::text from proposals where status = 'pending'`)).rows[0].id;
  const r = await decideProposal(db, pending, 'approve', human);
  assert.equal(r.status, 'dropped');
  assert.match(r.reasons[0], /already an alias/);
  assert.equal((await db.query('select count(*)::int n from revisions')).rows[0].n, n);
  assert.equal((await db.query('select status from proposals where id = $1', [pending])).rows[0].status, 'dropped');
}));

test('a claim whose source was already re-read once is not sent back again', () => withSchema('clean_once_only', async (db) => {
  await seed(db);
  await cleanOnce(db, { run: stub([edit({ edit: 'reextract_claim' })]) });
  // The re-read filed c2 again; its review fails again.
  await db.query(`
    insert into memories (agent_id, scope_kind, scope_id, body, example, origin)
      select 'arguments', 'entity', 'cg:solana', 'On "c2": still wrong',
             jsonb_build_object('call_id', call_id::text, 'key', 'c2', 'statement', 'c2', 'failed', '["target"]'::jsonb, 'note', 'x'), 'review'
      from claims where statement = 'c2' and status = 'live'`);
  const [c] = (await pendingCases(db, CLEAN_PROMPT, 10)).filter((x) => x.kind === 'claim') as ClaimCase[];
  assert.deepEqual(checkEdit(c, edit({ edit: 'reextract_claim' })), ['reextract_claim: its source was already re-read once']);
}));

test('a claim already flagged for re-extraction is not a case', () => withSchema('clean_flagged', async (db) => {
  await seed(db);
  await db.query(`update claims set reextract = 'asked' where statement = 'c2'`);
  assert.deepEqual((await pendingCases(db, CLEAN_PROMPT, 10)).map((c) => c.kind), ['entities']);
}));
