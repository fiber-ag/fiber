import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema, userMessage } from '../src/prompt.ts';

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
