import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntityId } from '../src/claim.ts';
import type { ArgumentsDraft, EpisodeInput, EvidenceDraft } from '../src/pipeline/arguments.ts';
import { mergeArguments } from '../src/pipeline/merge.ts';
import { createAgentEntities, entityId, linkNamedSpeakers } from '../src/pipeline/new-entities.ts';
import { withSchema } from './schema.ts';

test('entityId slugs a name into a person or org id', () => {
  assert.equal(entityId('person', 'Jensen Huang'), 'p:jensen-huang');
  assert.equal(entityId('org', 'NVIDIA Corp.'), 'o:nvidia-corp');
  assert.equal(entityId('person', 'José Müller'), 'p:jose-muller');
});

test('createAgentEntities reuses an alias match', () => withSchema('new_entities_reuse', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('o:tesla', 'org', 'Tesla, Inc.');
    insert into entity_aliases (entity_id, alias, mode) values ('o:tesla', 'Tesla', 'word_ci')`);
  const tx = await db.connect();
  try {
    const m = await createAgentEntities(tx, [{ key: 't', name: 'tesla', type: 'org' }], '1');
    assert.deepEqual([...m], [['new:t', 'o:tesla']]);
  } finally { tx.release(); }
  assert.equal((await db.query('select 1 from entities')).rowCount, 1);
}));

test('createAgentEntities creates once', () => withSchema('new_entities_once', async (db) => {
  const tx = await db.connect();
  try {
    const m = await createAgentEntities(tx, [{ key: 'a', name: 'Nvidia', type: 'org' }, { key: 'b', name: 'NVIDIA', type: 'org' }], '7');
    assert.deepEqual([...m], [['new:a', 'o:nvidia'], ['new:b', 'o:nvidia']]);
  } finally { tx.release(); }
  assert.deepEqual((await db.query(`select id, type, name, meta->>'origin' as origin from entities`)).rows, [{ id: 'o:nvidia', type: 'org', name: 'Nvidia', origin: 'agent' }]);
  assert.deepEqual((await db.query(`select alias from entity_aliases`)).rows.map((r) => r.alias).sort(), ['NVIDIA', 'Nvidia']);
}));

test('createAgentEntities reuses an exact_cs alias whatever the casing', () => withSchema('new_entities_cs', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('o:sec', 'org', 'U.S. Securities and Exchange Commission');
    insert into entity_aliases (entity_id, alias, mode) values ('o:sec', 'SEC', 'exact_cs')`);
  const tx = await db.connect();
  try {
    assert.deepEqual([...await createAgentEntities(tx, [{ key: 's', name: 'Sec', type: 'org' }], '1')], [['new:s', 'o:sec']]);
  } finally { tx.release(); }
  assert.equal((await db.query('select 1 from entities')).rowCount, 1);
}));

test('createAgentEntities files the new alias case-sensitive, so an ordinary word does not match it', () => withSchema('new_entities_alias_mode', async (db) => {
  const tx = await db.connect();
  try {
    await createAgentEntities(tx, [{ key: 'b', name: 'Block', type: 'org' }], '1');
  } finally { tx.release(); }
  assert.deepEqual((await db.query('select entity_id, alias, mode from entity_aliases')).rows, [{ entity_id: 'o:block', alias: 'Block', mode: 'exact_cs' }]);
  const tx2 = await db.connect();
  try {
    assert.deepEqual([...await createAgentEntities(tx2, [{ key: 'b', name: 'BLOCK', type: 'org' }], '2')], [['new:b', 'o:block']], 'reuse stays case-insensitive');
  } finally { tx2.release(); }
}));

test('a speaker named with no id is linked to the one person or org with that name or alias', () => withSchema('new_entities_speakers', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('o:binance', 'org', 'Binance'), ('p:kyle-samani', 'person', 'Kyle Samani'),
      ('cg:anthropic-ondo-tokenized-stock', 'asset', 'Anthropic'), ('p:ali', 'person', 'Ali'), ('o:ali', 'org', 'Ali');
    insert into entity_aliases (entity_id, alias, mode) values ('o:binance', 'Binance', 'word_ci')`);
  const ev = (name: string | null, entity_id: string | null = null): EvidenceDraft => ({ span: 0, quote: 'q', attribution: 'reported', speaker: { entity_id: entity_id as never, name, role: null } });
  const draft: ArgumentsDraft = { links: [], new_entities: [], claims: [{
    key: 'c1', statement: 's', stance: null, certainty: 'likely', condition: null, target: null, prediction: null, about: [],
    evidence: [ev('kyle samani'), ev('BINANCE'), ev('Anthropic'), ev('Ali'), ev(null), ev('Kyle Samani', 'p:other')],
  }] };
  const tx = await db.connect();
  try {
    const { draft: out, ids } = await linkNamedSpeakers(tx, draft, 'Kyle Samani said Binance, Anthropic and Ali agree.');
    // An asset is never a speaker, and a name two entities share is left for no one.
    assert.deepEqual(out.claims[0].evidence.map((e) => e.speaker.entity_id), ['p:kyle-samani', 'o:binance', null, null, null, 'p:other']);
    assert.deepEqual([...ids].sort(), ['o:binance', 'p:kyle-samani']);
  } finally { tx.release(); }
}));

test('a named speaker is linked only when the quote or item text names it, in the alias\'s own case rule', () => withSchema('new_entities_speakers_evidence', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('o:binance', 'org', 'Binance'), ('p:smith', 'person', 'Smith');
    insert into entity_aliases (entity_id, alias, mode) values ('o:binance', 'Binance', 'word_ci'), ('p:smith', 'Smith', 'exact_cs')`);
  const ev = (name: string, quote: string): EvidenceDraft => ({ span: 0, quote, attribution: 'reported', speaker: { entity_id: null, name, role: null } });
  const draft: ArgumentsDraft = { links: [], new_entities: [], claims: [{
    key: 'c1', statement: 's', stance: null, certainty: 'likely', condition: null, target: null, prediction: null, about: [],
    evidence: [ev('Binance', 'SOL rallied'), ev('binance', 'binance lists SOL'), ev('smith', 'Smith said so'), ev('Smith', 'Smith said so'), ev('Smith', 'smith said so')],
  }] };
  const tx = await db.connect();
  try {
    const { draft: out, ids } = await linkNamedSpeakers(tx, draft, 'SOL rallied. Smith said so.');
    assert.deepEqual(out.claims[0].evidence.map((e) => e.speaker.entity_id), [null, 'o:binance', null, 'p:smith', 'p:smith']);
    assert.deepEqual([...ids].sort(), ['o:binance', 'p:smith']);
  } finally { tx.release(); }
}));

test('a case-sensitive alias is not linked when quote and item text name it only in another case', () => withSchema('new_entities_speakers_case', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('p:smith', 'person', 'Smith');
    insert into entity_aliases (entity_id, alias, mode) values ('p:smith', 'Smith', 'exact_cs')`);
  const draft: ArgumentsDraft = { links: [], new_entities: [], claims: [{
    key: 'c1', statement: 's', stance: null, certainty: 'likely', condition: null, target: null, prediction: null, about: [],
    evidence: [{ span: 0, quote: 'smith said so', attribution: 'reported', speaker: { entity_id: null, name: 'Smith', role: null } }],
  }] };
  const tx = await db.connect();
  try {
    const { draft: out, ids } = await linkNamedSpeakers(tx, draft, 'smith said so.');
    assert.deepEqual(out.claims[0].evidence.map((e) => e.speaker.entity_id), [null]);
    assert.deepEqual([...ids], []);
  } finally { tx.release(); }
}));

test('primary evidence on a turn with a verified voice keeps that voice when the named speaker is someone else', () => withSchema('new_entities_speakers_voice', async (db) => {
  await db.query(`insert into entities (id, type, name) values ('p:kyle-samani', 'person', 'Kyle Samani'), ('p:guy', 'person', 'Guy Young');
    insert into entity_aliases (entity_id, alias, mode) values ('p:kyle-samani', 'Kyle Samani', 'word_ci')`);
  const input: EpisodeInput = {
    episode: { id: '1', source_id: 's', kind: 'stream', title: 'Kyle Samani joins the show', url: 'u', published_at: new Date('2026-12-01T10:00:00Z') },
    spans: [
      { id: '20', ord: 0, text: 'Thanks Kyle Samani for coming on.', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T10:00:00Z'), voice_label: 'S1', person_id: 'p:guy', speaker: 'Guy Young' },
      { id: '21', ord: 1, text: 'SOL goes to 500 this cycle.', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T10:01:00Z'), voice_label: 'S1', person_id: 'p:guy', speaker: 'Guy Young' },
    ],
    candidates: [{ id: 'cg:solana' as EntityId, name: 'Solana', type: 'asset' }, { id: 'p:guy' as EntityId, name: 'Guy Young', type: 'person' }],
  };
  const draft: ArgumentsDraft = { links: [], new_entities: [], claims: [{
    key: 'c1', statement: 's', stance: null, certainty: 'likely', condition: null, target: null, prediction: null, about: ['cg:solana' as EntityId],
    evidence: [{ span: 1, quote: 'SOL goes to 500 this cycle', attribution: 'primary', speaker: { entity_id: null, name: 'Kyle Samani', role: 'guest' } }],
  }] };
  const tx = await db.connect();
  try {
    const { draft: out, ids } = await linkNamedSpeakers(tx, draft, [input.episode.title, ...input.spans.map((s) => s.text)].join('\n'), input.spans);
    assert.deepEqual(out.claims[0].evidence[0].speaker, { entity_id: 'p:guy', name: 'Guy Young', role: null });
    assert.deepEqual([...ids], ['p:guy']);
    const merged = mergeArguments(out, input);
    assert.deepEqual(merged.claims.map((c) => [c.key, c.evidence.map((e) => [e.span_id, e.speaker.entity_id, e.speaker_source])]), [['c1', [['21', 'p:guy', 'transcript']]]]);
  } finally { tx.release(); }
}));
