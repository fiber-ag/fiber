import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgentEntities, entityId, qualifyNewKeys, resolveNewEntities } from '../src/pipeline/new-entities.ts';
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

test('a topic is created with a t: id, and a sentence is not a topic', () => withSchema('new_entities_topic', async (db) => {
  assert.equal(entityId('topic', 'Physical AI'), 't:physical-ai');
  const c = await db.connect();
  try {
    const m = await createAgentEntities(c, [{ key: 'a', name: 'physical AI', type: 'topic' }, { key: 'b', name: 'the market for physical AI will be larger', type: 'topic' }], '1');
    assert.deepEqual([...m], [['new:a', 't:physical-ai']]);
    assert.deepEqual((await c.query(`select id, type, meta->>'status' as status from entities`)).rows, [{ id: 't:physical-ai', type: 'topic', status: 'live' }]);
    assert.deepEqual([...await resolveNewEntities(db, [{ key: 'x', name: 'Physical AI', type: 'topic' }, { key: 'y', name: 'Nobody Inc', type: 'org' }])], [['new:x', 't:physical-ai']], 'read-only: an unknown name resolves to nothing');
    assert.equal((await c.query('select count(*)::int n from entities')).rows[0].n, 1);
  } finally { c.release(); }
}));

test('qualifyNewKeys reads a proposal named by its bare key as new:<key>, and leaves a real candidate id alone', () => {
  const speaker = { entity_id: null, name: null, role: null };
  const c = (about: string[], stance: string | null = null) => ({ key: 'c', statement: 's', stance: stance ? { value: 'neutral' as const, entity_id: stance as never } : null, certainty: 'likely' as const,
    condition: null, target: null, prediction: null, about: about as never[], evidence: [{ span: 0, quote: 'q', attribution: 'primary' as const, speaker: { ...speaker, entity_id: 'n2' as never } }] });
  const out = qualifyNewKeys({
    claims: [c(['t:dats', 'cg:solana', 'new:n1'], 't:dats')],
    links: [],
    new_entities: [{ key: 't:dats', name: 'digital asset treasuries', type: 'topic' }, { key: 'n1', name: 'Bitwise', type: 'org' }, { key: 'n2', name: 'Matt Hougan', type: 'person' }, { key: 'cg:solana', name: 'Sol', type: 'org' }],
  }, new Set(['cg:solana']));
  assert.deepEqual(out.claims[0].about, ['new:t:dats', 'cg:solana', 'new:n1']);
  assert.equal(out.claims[0].stance?.entity_id, 'new:t:dats');
  assert.equal(out.claims[0].evidence[0].speaker.entity_id, 'new:n2');
});
