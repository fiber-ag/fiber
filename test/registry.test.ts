import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holderEntity, loadHandWritten } from '../src/registry.ts';
import { MACRO_MARKETS } from '../src/classify.ts';
import { moveTargets } from '../src/move-math.ts';

test('a treasury company drops legal suffixes and notes, and matches case-sensitively', () => {
  assert.deepEqual(holderEntity({ id: 'galaxy-digital-holdings-ltd', symbol: 'GLXY.US', name: 'Galaxy Digital Holdings Ltd', country: 'US' }), {
    id: 'o:galaxy-digital-holdings-ltd',
    type: 'org',
    name: 'Galaxy Digital',
    meta: { coingecko_treasury_id: 'galaxy-digital-holdings-ltd', ticker: 'GLXY.US', country: 'US' },
    aliases: [{ alias: 'Galaxy Digital', mode: 'exact_cs' }],
  });
  assert.equal(holderEntity({ id: 'semler-scientific', symbol: 'SMLR.US', name: 'Semler Scientific (acquired by Strive)', country: 'US' }).name, 'Semler Scientific');
  assert.equal(holderEntity({ id: 'x', symbol: 'X', name: 'TORICO Co.,Ltd.', country: 'JP' }).name, 'TORICO');
});

test('ordinary-word company names keep only their extra aliases', () => {
  assert.deepEqual(holderEntity({ id: 'block', symbol: 'XYZ.US', name: 'Block', country: 'US' }).aliases, [{ alias: 'Block Inc', mode: 'exact_cs' }]);
  assert.deepEqual(holderEntity({ id: 'bullish', symbol: 'BLSH.US', name: 'Bullish', country: 'US' }).aliases, []);
});

test('a government holder is tracked without aliases', () => {
  const e = holderEntity({ id: 'united-states', symbol: null, name: 'United States', country: 'US' });
  assert.equal(e.name, 'United States');
  assert.deepEqual(e.aliases, []);
});

test('every macro market has one topic entity whose market key maps to crypto proxies', async () => {
  const topics = (await loadHandWritten()).filter((e) => e.type === 'topic');
  assert.deepEqual(topics.map((t) => t.meta.market).sort(), [...MACRO_MARKETS].sort());
  for (const t of topics) assert.ok(moveTargets([t.meta.market as string]).length > 0, `${t.id} has proxies`);
  assert.ok(topics.every((t) => t.id === `t:${t.meta.market}` && (t.aliases.filter((a) => a.mode === 'word_ci').length) >= 2));
});
