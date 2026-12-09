import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TARGETS, type EntityId } from '../src/claim.ts';
import { runAgent } from '../src/agent.ts';
import type { RunClaude } from '../src/llm.ts';
import { argumentsAgent, loadEpisodeInput } from '../src/pipeline/run.ts';
import { buildArticleEpisodes } from '../src/pipeline/episodes.ts';
import { draftClaim, meta, withSchema } from './schema.ts';
import { argumentsMessage, argumentsSchema, parseArguments, type EpisodeInput } from '../src/pipeline/arguments.ts';

const fixture: EpisodeInput = {
  episode: { id: 'e1', source_id: 'rss:reuters', kind: 'article', title: 'Fed signals cut', url: 'https://x.test/a', published_at: new Date('2026-12-01T10:00:00Z') },
  spans: [
    { id: 's0', ord: 0, text: 'Fed signals cut', char_start: 0, char_end: 15, said_at: new Date('2026-12-01T10:00:00Z') },
    { id: 's1', ord: 1, text: 'Powell said a rate cut is coming in March.', char_start: 17, char_end: 59, said_at: new Date('2026-12-01T10:00:00Z') },
  ],
  candidates: [{ id: 't:rates' as EntityId, name: 'Interest rates', type: 'topic' }],
};

test('argumentsMessage numbers spans by ord and lists candidates', () => {
  const msg = argumentsMessage(fixture);
  assert.ok(msg.includes('Published: 2026-12-01T10:00:00.000Z'));
  assert.ok(msg.includes('[1] Powell said a rate cut is coming in March.'));
  assert.ok(msg.includes('- t:rates | Interest rates | topic'));
});

test('argumentsSchema closes targets and relations; parseArguments rejects missing arrays', () => {
  const s = argumentsSchema() as any;
  assert.deepEqual(s.properties.links.items.properties.rel.enum, ['supports', 'attacks']);
  assert.deepEqual(s.properties.claims.items.properties.target.anyOf[0].enum, [...TARGETS]);
  assert.equal(s.properties.claims.items.properties.about.minItems, 1);
  assert.equal(s.properties.claims.items.properties.evidence.minItems, 1);
  assert.throws(() => parseArguments({ claims: [] }), /no links array/);
  assert.throws(() => parseArguments({ links: [] }), /no claims array/);
  assert.deepEqual(parseArguments({ claims: [], links: [] }), { claims: [], links: [], new_entities: [] });
});

test('argumentsSchema lets a stance name only a tradable candidate', () => {
  const stanceOf = (candidates: EpisodeInput['candidates']) => (argumentsSchema({ ...fixture, candidates }) as any).properties.claims.items.properties.stance;
  const tradable = stanceOf([
    { id: 'cg:solana' as EntityId, name: 'Solana', type: 'asset', tradable: true },
    { id: 'o:coinbase' as EntityId, name: 'Coinbase', type: 'org', tradable: true },
    { id: 'p:vitalik-buterin' as EntityId, name: 'Vitalik Buterin', type: 'person', tradable: false },
    { id: 'o:sec' as EntityId, name: 'SEC', type: 'org' },
  ]);
  assert.deepEqual(tradable.anyOf[0].properties.entity_id, { type: 'string', enum: ['cg:solana', 'o:coinbase'] });
  assert.deepEqual(tradable.anyOf[1], { type: 'null' });
  assert.deepEqual(stanceOf(fixture.candidates), { type: 'null' }, 'no tradable candidate, no stance');
  assert.deepEqual((argumentsSchema() as any).properties.claims.items.properties.stance.anyOf[0].properties.entity_id, { type: 'string' });
});

test('argumentsSchema with allowUnverifiedOrgs lets a stance name any org, never a person or topic', () => {
  const candidates: EpisodeInput['candidates'] = [
    { id: 'cg:solana' as EntityId, name: 'Solana', type: 'asset', tradable: true },
    { id: 'o:nvidia' as EntityId, name: 'Nvidia', type: 'org', tradable: false },
    { id: 'p:vitalik-buterin' as EntityId, name: 'Vitalik Buterin', type: 'person', tradable: false },
    { id: 't:rates' as EntityId, name: 'Interest rates', type: 'topic' },
  ];
  const stance = (argumentsSchema({ ...fixture, candidates }, { allowUnverifiedOrgs: true }) as any).properties.claims.items.properties.stance;
  assert.deepEqual(stance.anyOf[0].properties.entity_id, { anyOf: [{ type: 'string', enum: ['cg:solana', 'o:nvidia'] }, { type: 'string', pattern: '^new:' }] }, 'a new org may take a stance once verified');
  const strict = (argumentsSchema({ ...fixture, candidates }) as any).properties.claims.items.properties.stance;
  assert.deepEqual(strict.anyOf[0].properties.entity_id, { type: 'string', enum: ['cg:solana'] }, 'strict by default');
});

test('argumentsMessage marks tradable candidates', () => {
  const msg = argumentsMessage({ ...fixture, candidates: [...fixture.candidates, { id: 'o:coinbase' as EntityId, name: 'Coinbase', type: 'org', tradable: true }] });
  assert.ok(msg.includes('- o:coinbase | Coinbase | org | tradable'));
  assert.ok(msg.includes('- t:rates | Interest rates | topic\n'));
});

test('parseArguments clears a pre-v5 string stance and keeps an object one', () => {
  const claim = (stance: unknown) => ({ key: 'c1', stance });
  const out = parseArguments({ claims: [claim('bullish'), claim({ value: 'bearish', entity_id: 'cg:solana' }), claim(null)], links: [] });
  assert.deepEqual(out.claims.map((c) => c.stance), [null, { value: 'bearish', entity_id: 'cg:solana' }, null]);
});

test('video schema requires kind, stream schema does not', () => {
  const item = (opts?: { withKind?: boolean }) => (argumentsSchema(fixture, opts) as any).properties.claims.items;
  assert.ok(item({ withKind: true }).required.includes('kind'));
  assert.deepEqual(item({ withKind: true }).properties.kind, { type: 'string', enum: ['prediction', 'fact', 'opinion'] });
  assert.ok(!item().required.includes('kind'));
  assert.equal(item().properties.kind, undefined);
});

test('argumentsMessage shows the title speaker only when set', () => {
  const plain = argumentsMessage(fixture);
  assert.ok(!plain.includes('Likely speaker'));
  const withSpeaker = argumentsMessage({ ...fixture, episode: { ...fixture.episode, title_speaker: { id: 'p:greg-osuri', name: 'Greg Osuri' } } });
  assert.ok(withSpeaker.includes('Title: Fed signals cut\nLikely speaker (from title): Greg Osuri [p:greg-osuri]\n'));
  assert.equal(argumentsMessage({ ...fixture, episode: { ...fixture.episode, title_speaker: null } }), plain);
});

test('argumentsSchema declares new entities and parseArguments defaults them to none', () => {
  const s = argumentsSchema() as any;
  assert.deepEqual(s.required, ['claims', 'links', 'new_entities']);
  assert.deepEqual(s.properties.new_entities.items.properties.type.enum, ['person', 'org']);
  assert.deepEqual(parseArguments({ claims: [], links: [] }).new_entities, []);
  assert.deepEqual(parseArguments({ claims: [], links: [], new_entities: [{ key: 'n', name: 'Nvidia', type: 'org' }] }).new_entities, [{ key: 'n', name: 'Nvidia', type: 'org' }]);
});

test('claims about a new entity are filed', () => withSchema('arguments_new_entity', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('a1', 's-rss', 'https://example.com/a1', 'Chip news', E'Nvidia beat earnings. ' || repeat('Chip demand remained strong across data centers. ', 4) || E'\n\nThe SEC sued a broker. ' || repeat('Regulators cited disclosure lapses in retail accounts. ', 4), '2026-12-01T10:00:00Z', 'in');
    insert into entities (id, type, name) values ('o:sec', 'org', 'SEC');
    insert into entity_aliases (entity_id, alias, mode) values ('o:sec', 'SEC', 'exact_cs');
  `);
  await buildArticleEpisodes(db);
  const { rows: [ep] } = await db.query('select id::text from episodes');
  const input = await loadEpisodeInput(db, ep.id);
  const agent = await argumentsAgent('v6', { version: 'v6', body: 'test' }, { enableCoinGeckoTools: false });
  const run: RunClaude = async () => ({
    output: { claims: [draftClaim('c1', 'new:n', 1, 'Nvidia beat earnings', 'new:n')], links: [], new_entities: [{ key: 'n', name: 'Nvidia', type: 'org' }] },
    meta: meta(),
  });
  const r = await runAgent(db, agent, { kind: 'episode', id: ep.id }, input, run);
  assert.equal(r.error, null);
  assert.deepEqual((await db.query(`select id, meta->>'origin' as origin from entities where id = 'o:nvidia'`)).rows, [{ id: 'o:nvidia', origin: 'agent' }]);
  assert.deepEqual((await db.query(`select c.status, e.dst_id from claims c join edges e on e.src_id = c.id::text and e.rel = 'about'`)).rows, [{ status: 'live', dst_id: 'o:nvidia' }]);
  assert.deepEqual((await db.query(`select dropped from llm_calls`)).rows, [{ dropped: [] }]);
}));

test('the stream schema has no new entities', () => {
  const stream = { ...fixture, episode: { ...fixture.episode, kind: 'stream' as const } };
  const s = argumentsSchema(stream, { allowUnverifiedOrgs: true }) as any;
  assert.equal(s.properties.new_entities, undefined);
  assert.deepEqual(s.required, ['claims', 'links']);
  assert.ok(!JSON.stringify(s).includes('new:'));
  assert.ok((argumentsSchema(fixture, { allowUnverifiedOrgs: true }) as any).properties.new_entities);
});

test('an article stance may name a new org whenever unverified orgs are allowed, even with no org candidate', () => {
  const stance = (argumentsSchema(fixture, { allowUnverifiedOrgs: true }) as any).properties.claims.items.properties.stance;
  assert.deepEqual(stance.anyOf[0].properties.entity_id, { type: 'string', pattern: '^new:' });
});
