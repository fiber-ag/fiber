import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TARGETS, type EntityId } from '../src/claim.ts';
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
  assert.deepEqual(parseArguments({ claims: [], links: [] }), { claims: [], links: [] });
});
