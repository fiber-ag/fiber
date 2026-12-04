import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema, keepCandidates, schemaFor, userMessage } from '../src/prompt.ts';

test('schema limits entity ids and speaker to the item candidates', () => {
  const signal = buildSchema(['cg:bitcoin', 'p:michael-saylor']).properties.signals.items.properties;
  assert.deepEqual(signal.entities.items.properties.id, { type: 'string', enum: ['cg:bitcoin', 'p:michael-saylor'] });
  assert.deepEqual(signal.speaker, {
    anyOf: [{ type: 'string', enum: ['cg:bitcoin', 'p:michael-saylor'] }, { type: 'null' }],
  });
});

test('a stream item tells the model its body is a speech-to-text transcript', () => {
  const item = { source_id: 'bloomberg-live', title: 'Bloomberg Live 14:00-14:01 UTC', body: 'Bitcoin is up.', candidates: [] };
  assert.deepEqual(userMessage({ ...item, source_kind: 'stream' }, []).split('\n').slice(0, 4), [
    'Source: bloomberg-live',
    'Source: live TV speech-to-text transcript. Capitalisation and names may be misspelt; quote the transcript exactly as written.',
    'Each body line is one speaker turn, "[mm:ss Sn] text": Sn is an anonymous voice, not a name. "[mm:ss Sn = Name, role] text" is a voice the transcript itself has named. Quote from within one turn, without the bracket.',
    'Title: Bloomberg Live 14:00-14:01 UTC',
  ]);
  assert.equal(userMessage({ ...item, source_kind: 'rss' }, []).split('\n')[1], 'Title: Bloomberg Live 14:00-14:01 UTC');
});

test('v5 and later use one schema for every item; v4 keeps per-item enums', () => {
  const v4 = schemaFor('v4', ['cg:bitcoin']).properties.signals.items.properties;
  assert.deepEqual(v4.entities.items.properties.id, { type: 'string', enum: ['cg:bitcoin'] });
  assert.deepEqual(JSON.stringify(schemaFor('v5', ['cg:bitcoin'])), JSON.stringify(schemaFor('v5', ['o:sec', 'p:x'])));
  assert.deepEqual(schemaFor('v5', ['cg:bitcoin']).properties.signals.items.properties.entities.items.properties.id, { type: 'string' });
});

test('keepCandidates drops ids outside the candidate list and signals left with no entity', () => {
  const base = { quote: 'q', statement: 's', kind: 'fact', polarity: 'none', specific: true, novel: true, major: false } as const;
  const out = keepCandidates([
    { ...base, entities: [{ id: 'cg:bitcoin', role: 'subject' }, { id: 'o:invented', role: 'mentioned' }], speaker: 'p:invented' },
    { ...base, entities: [{ id: 'o:invented', role: 'subject' }], speaker: null },
    { ...base, entities: [{ id: 'cg:bitcoin', role: 'subject' }], speaker: 'p:michael-saylor' },
  ], ['cg:bitcoin', 'p:michael-saylor']);
  assert.deepEqual(out.map((s) => [s.entities.map((e) => e.id), s.speaker]), [
    [['cg:bitcoin'], null],
    [['cg:bitcoin'], 'p:michael-saylor'],
  ]);
});

test('v6 adds a required attribution field to the fixed schema; v5 has none', () => {
  const v6 = schemaFor('v6', ['cg:bitcoin']).properties.signals.items;
  assert.deepEqual(v6.properties.attribution, { type: 'string', enum: ['primary', 'reported'] });
  assert.ok(v6.required.includes('attribution'));
  assert.equal(JSON.stringify(schemaFor('v6', ['cg:bitcoin'])), JSON.stringify(schemaFor('v6', ['o:sec'])));
  const v5 = schemaFor('v5', ['cg:bitcoin']).properties.signals.items;
  assert.equal('attribution' in v5.properties, false);
  assert.equal(v5.required.includes('attribution'), false);
});
