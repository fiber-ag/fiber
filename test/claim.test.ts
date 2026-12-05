import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { checkDraft, draftSchema, type ClaimDraft, type DeskContext, type EntityId } from '../src/claim.ts';

const id = (s: string) => s as EntityId;
const ctx: DeskContext = {
  entities: new Map([[id('p:elon-musk'), 'person'], [id('o:spacex'), 'org'], [id('cg:bitcoin'), 'asset'], [id('t:ai-trade'), 'topic']]),
  targets: ['revenue', 'earnings', 'price'],
};
const src = { title: 'Musk on Bloomberg TV', body: 'Musk said: "SpaceX earnings are going to double by next spring, no question."' };
const saidAt = '2026-12-10T15:00:00Z';

const spacex: ClaimDraft = {
  speaker: { entity_id: id('p:elon-musk'), name: 'Elon Musk', role: 'CEO, SpaceX' },
  attribution: 'primary',
  entity: id('o:spacex'),
  target: 'earnings',
  claim: 'SpaceX earnings will increase by 2x',
  quote: 'SpaceX earnings are going to double by next spring',
  stance: 'bullish',
  certainty: 'certain',
  condition: null,
  prediction: { type: 'event', resolves_if: 'SpaceX reported earnings for the period ending by 2027-04-01 are at least 2x the prior period', threshold: { direction: 'up', value: 2, unit: 'x' }, target_time: '2027-04-01' },
  metadata: {},
};

test('checkDraft accepts the sketch example and rejects each broken field', () => {
  assert.equal(checkDraft(spacex, src, saidAt, ctx), null);
  assert.equal(checkDraft({ ...spacex, quote: 'SpaceX earnings will triple' }, src, saidAt, ctx), 'quote not in source');
  assert.equal(checkDraft({ ...spacex, entity: id('o:tesla') }, src, saidAt, ctx), 'unknown entity o:tesla');
  assert.equal(checkDraft({ ...spacex, speaker: { ...spacex.speaker, entity_id: id('t:ai-trade') } }, src, saidAt, ctx), 'speaker t:ai-trade is not a person or org');
  assert.equal(checkDraft({ ...spacex, target: 'inflation' }, src, saidAt, ctx), 'target inflation not on this desk');
  assert.equal(
    checkDraft({ ...spacex, prediction: { type: 'price', asset: id('o:spacex'), threshold: { direction: 'up', value: 2, unit: 'x' }, target_time: null } }, src, saidAt, ctx),
    'price prediction on non-asset o:spacex',
  );
  assert.equal(checkDraft({ ...spacex, prediction: { ...spacex.prediction!, target_time: '2026-01-01' } }, src, saidAt, ctx), 'target_time not after said_at');
  assert.equal(checkDraft({ ...spacex, prediction: null }, src, saidAt, ctx), null);
});

test('draftSchema closes the target vocabulary to the desk', () => {
  const target = draftSchema(['revenue']).properties.claims.items.properties.target;
  assert.deepEqual(target, { anyOf: [{ type: 'string', enum: ['revenue'] }, { type: 'null' }] });
});

test('claims table stores the sketch example and a resolution', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate claim_resolutions, claims, signal_markets, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources (id, kind, url, tier) values ('bbg-tv', 'stream', 'https://youtube.com/abcd123', 1)`);
    await db.query(`insert into entities (id, type, name) values ('p:elon-musk', 'person', 'Elon Musk'), ('o:spacex', 'org', 'SpaceX'), ('t:ai-trade', 'topic', 'AI trade')`);
    await db.query(`insert into items (id, source_id, url, title, body, triage) values ('i1', 'bbg-tv', 'https://youtube.com/abcd123', $1, $2, 'in')`, [src.title, src.body]);
    const callId = (await db.query(`insert into llm_calls (item_id, step, prompt_version, model, input) values ('i1', 'desk:tech', 'v1', 'test', '') returning id`)).rows[0].id;
    const claimId = (await db.query(
      `insert into claims (item_id, call_id, desk, speaker_entity_id, speaker_name, speaker_role, attribution, entity_id, target, claim, quote,
                           quote_at_s, said_at, stance, certainty, prediction, target_time)
       values ('i1', $1, 'tech', 'p:elon-musk', 'Elon Musk', 'CEO, SpaceX', 'primary', 'o:spacex', 'earnings', $2, $3, 754, $4, 'bullish', 'certain', $5, '2027-04-01')
       returning id`,
      [callId, spacex.claim, spacex.quote, saidAt, spacex.prediction],
    )).rows[0].id;
    await db.query(`insert into claim_resolutions (claim_id, verdict, evidence) values ($1, 'unresolvable', '{"why":"private company"}')`, [claimId]);
    const row = (await db.query(
      `select c.claim, c.prediction->>'type' as type, c.target_time::text, r.verdict
       from claims c join claim_resolutions r on r.claim_id = c.id`,
    )).rows[0];
    assert.deepEqual(row, { claim: 'SpaceX earnings will increase by 2x', type: 'event', target_time: '2027-04-01', verdict: 'unresolvable' });
    await assert.rejects(() => db.query(`insert into claims (item_id, call_id, desk, speaker_name, attribution, entity_id, claim, quote, said_at, stance, certainty, prediction)
      values ('i1', $1, 'tech', 'x', 'primary', 'o:spacex', 'c', 'q', now(), 'bullish', 'certain', '{"type":"vibes"}')`, [callId]), /claims_prediction_check/);
  } finally {
    await db.end();
  }
});
