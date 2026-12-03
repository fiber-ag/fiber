import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema } from '../src/prompt.ts';

test('schema limits entity ids and speaker to the item candidates', () => {
  const signal = buildSchema(['cg:bitcoin', 'p:michael-saylor']).properties.signals.items.properties;
  assert.deepEqual(signal.entities.items.properties.id, { type: 'string', enum: ['cg:bitcoin', 'p:michael-saylor'] });
  assert.deepEqual(signal.speaker, {
    anyOf: [{ type: 'string', enum: ['cg:bitcoin', 'p:michael-saylor'] }, { type: 'null' }],
  });
});
