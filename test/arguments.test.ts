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

test('the arguments agent sends the same schema for every episode, so the cached prefix is shared', async () => {
  const agent = await argumentsAgent('v5', { version: 'v5', body: 'test' }, { enableCoinGeckoTools: false });
  const other: EpisodeInput = { ...fixture, candidates: [{ id: 'cg:solana' as EntityId, name: 'Solana', type: 'asset', tradable: true }, { id: 'o:nvidia' as EntityId, name: 'Nvidia', type: 'org' }] };
  assert.equal(JSON.stringify(agent.schema(other)), JSON.stringify(agent.schema(fixture)));
  assert.deepEqual((agent.schema(fixture) as any).properties.claims.items.properties.stance.anyOf[0].properties.entity_id, { type: 'string' });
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

test('article, stream and video schemas all require kind', () => {
  const stream = { ...fixture, episode: { ...fixture.episode, kind: 'stream' as const } };
  for (const input of [fixture, stream]) {
    const item = (argumentsSchema(input) as any).properties.claims.items;
    assert.ok(item.required.includes('kind'));
    assert.deepEqual(item.properties.kind, { type: 'string', enum: ['prediction', 'fact', 'opinion'] });
  }
});

test('only a video prediction says whether its date was estimated', () => {
  const variants = (input?: EpisodeInput) => (argumentsSchema(input) as any).properties.claims.items.properties.prediction.anyOf[0].anyOf;
  const video = { ...fixture, episode: { ...fixture.episode, kind: 'stream' as const, video: true } };
  for (const v of variants(video)) {
    assert.ok(v.required.includes('time_estimated'));
    assert.deepEqual(v.properties.time_estimated, { type: 'boolean' });
  }
  for (const v of variants(fixture)) assert.ok(!('time_estimated' in v.properties));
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

test('a video window proposes people, orgs and topics, and shows its description', () => {
  const video = { ...fixture, episode: { ...fixture.episode, kind: 'stream' as const, video: true, description: 'A  talk\nabout robots. ' + 'x'.repeat(2000) } };
  const s = argumentsSchema(video) as any;
  assert.deepEqual(s.required, ['claims', 'links', 'new_entities']);
  assert.deepEqual(s.properties.new_entities.items.properties.type.enum, ['person', 'org', 'topic']);
  const line = argumentsMessage(video).split('\n').find((l) => l.startsWith('Description: '))!;
  assert.ok(line.startsWith('Description: A talk about robots. x'));
  assert.equal(line.length, 'Description: '.length + 800);
  assert.ok(!argumentsMessage(fixture).includes('Description:'));
});

test('the stream schema has no new entities', () => {
  const stream = { ...fixture, episode: { ...fixture.episode, kind: 'stream' as const } };
  const s = argumentsSchema(stream) as any;
  assert.equal(s.properties.new_entities, undefined);
  assert.deepEqual(s.required, ['claims', 'links']);
  assert.ok(!JSON.stringify(s).includes('new:'));
  assert.ok((argumentsSchema(fixture) as any).properties.new_entities);
});

test('a price forecast about a company named only by its bare name is filed on its xStock and can be priced', () => withSchema('arguments_company_xstock', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1);
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('a1', 's-rss', 'https://example.com/a1', 'Chip news', E'Nvidia will top $250 by March. ' || repeat('Chip demand remained strong across data centers. ', 8), '2026-12-01T10:00:00Z', 'in');
    insert into entities (id, type, name, meta) values
      ('o:nvidia', 'org', 'NVIDIA', '{"coingecko_stock_id": "nvidia-xstock"}'),
      ('cg:nvidia-xstock', 'asset', 'NVIDIA xStock', '{"coingecko_id": "nvidia-xstock", "platforms": {"solana": "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh"}}');
    insert into entity_aliases (entity_id, alias, mode) values ('o:nvidia', 'Nvidia', 'word_ci'), ('cg:nvidia-xstock', 'NVDAx', 'exact_cs');
  `);
  await buildArticleEpisodes(db);
  const { rows: [ep] } = await db.query('select id::text from episodes');
  const input = await loadEpisodeInput(db, ep.id);
  assert.deepEqual(input.candidates, [
    { id: 'cg:nvidia-xstock', name: 'NVIDIA xStock', type: 'asset', tradable: true },
    { id: 'o:nvidia', name: 'NVIDIA', type: 'org', tradable: true },
  ]);
  const agent = await argumentsAgent('v6', { version: 'v6', body: 'test' }, { enableCoinGeckoTools: false });
  const prediction = { type: 'price', asset: 'cg:nvidia-xstock', threshold: { direction: 'up', value: 250, unit: 'usd' }, target_time: '2027-03-31' };
  const run: RunClaude = async () => ({
    output: { claims: [{ ...draftClaim('c1', 'o:nvidia', 1, 'Nvidia will top $250 by March', null), kind: 'prediction', prediction }], links: [], new_entities: [] },
    meta: meta(),
  });
  const r = await runAgent(db, agent, { kind: 'episode', id: ep.id }, input, run);
  assert.equal(r.error, null);
  assert.deepEqual((await db.query(`select dropped from llm_calls`)).rows, [{ dropped: [] }]);
  assert.deepEqual((await db.query(
    `select c.kind, e.dst_id as about, a.meta->>'coingecko_id' as coingecko_id
     from claims c join edges e on e.src_id = c.id::text and e.rel = 'about'
     left join entities a on a.id = c.prediction->>'asset'`)).rows,
    [{ kind: 'prediction', about: 'o:nvidia', coingecko_id: 'nvidia-xstock' }]);
}));

test('a video window shows the turn before it ahead of its turns, and the claims filed earlier by an id to link to', () => {
  const video: EpisodeInput = { ...fixture, episode: { ...fixture.episode, kind: 'stream', video: true },
    earlier: { claims: [{ id: '77', statement: 'Kyle Samani says every other DAT is an ETF' }], turn: { ord: 0, voice_label: 'S1', speaker: 'Kyle Samani', person_id: 'p:kyle-samani', text: 'we compounded at roughly' } } };
  const lines = argumentsMessage(video).split('\n');
  const at = (s: string) => lines.findIndex((l) => l.startsWith(s));
  assert.ok(at('Turn before this window') > 0 && at('Turn before this window') < at('Turns:'));
  assert.equal(lines[at('Turn before this window') + 1], '[0] (S1 = Kyle Samani; p:kyle-samani) we compounded at roughly');
  assert.ok(at('Claims already filed from earlier in this video') > at('Turns:') && at('Claims already filed from earlier in this video') < at('Candidate entities:'));
  assert.ok(lines.includes('- e77 | Kyle Samani says every other DAT is an ETF'));
  assert.ok(!argumentsMessage(fixture).includes('Turn before this window') && !argumentsMessage(fixture).includes('Claims already filed'));
});
