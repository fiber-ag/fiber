import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assetEntity, canonical, holderEntity, isTradable, loadAliases, loadHandWritten, preferXStocks } from '../src/registry.ts';
import { buildMatcher } from '../src/triage.ts';
import { withSchema } from './schema.ts';
import { MACRO_MARKETS } from '../src/classify.ts';
import { moveTargets } from '../src/move-math.ts';

test('a treasury company drops legal suffixes and notes, and matches case-sensitively', () => {
  assert.deepEqual(holderEntity({ id: 'galaxy-digital-holdings-ltd', symbol: 'GLXY.US', name: 'Galaxy Digital Holdings Ltd', country: 'US' }), {
    id: 'o:galaxy-digital-holdings-ltd',
    type: 'org',
    name: 'Galaxy Digital',
    meta: { coingecko_treasury_id: 'galaxy-digital-holdings-ltd', ticker: 'GLXY.US', country: 'US', us_ticker: 'GLXY' },
    aliases: [{ alias: 'Galaxy Digital', mode: 'exact_cs' }],
  });
  assert.equal(holderEntity({ id: 'semler-scientific', symbol: 'SMLR.US', name: 'Semler Scientific (acquired by Strive)', country: 'US' }).name, 'Semler Scientific');
  assert.equal(holderEntity({ id: 'x', symbol: 'X', name: 'TORICO Co.,Ltd.', country: 'JP' }).name, 'TORICO');
});

test('only a .US symbol gives a holder a US ticker', () => {
  const us = (symbol: string | null) => holderEntity({ id: 'x', symbol, name: 'X Corp', country: null }).meta.us_ticker;
  assert.equal(us('MSTR.US'), 'MSTR');
  assert.deepEqual([us('3350.T'), us('DGX.V'), us('LIT.AX'), us('SPCX'), us(null)], [undefined, undefined, undefined, undefined, undefined]);
});

test('isTradable: a coin, or an org with a US ticker', () => {
  assert.equal(isTradable({ type: 'asset' }), true);
  assert.equal(isTradable({ type: 'org', meta: { us_ticker: 'COIN' } }), true);
  assert.equal(isTradable({ type: 'org', meta: { us_ticker: '' } }), false);
  assert.equal(isTradable({ type: 'org', meta: { coingecko_stock_id: 'nvidia-xstock' } }), true);
  assert.equal(isTradable({ type: 'org', meta: { coingecko_stock_id: '' } }), false);
  assert.equal(isTradable({ type: 'org', meta: { ticker: '3350.T' } }), false);
  assert.equal(isTradable({ type: 'person', meta: {} }), false);
  assert.equal(isTradable({ type: 'person', meta: { us_ticker: 'COIN' } }), false);
  assert.equal(isTradable({ type: 'topic' }), false);
  assert.equal(isTradable({ type: 'asset', meta: { coingecko_id: 'nvidia-bstocks' } }), false, 'a tokenized stock off Solana');
  assert.equal(isTradable({ type: 'asset', meta: { coingecko_id: 'nvidia-xstock', platforms: { solana: 'Xsc9qvGR' } } }), true);
  assert.equal(isTradable({ type: 'asset', meta: { coingecko_id: 'bitcoin' } }), true, 'a coin needs no Solana mint');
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

test('aliases follow alias_of to the canonical entity, and a retracted alias is not followed', () => withSchema('alias_of_test', async (db) => {
  await db.query(`
    insert into entities (id, type, name) values ('p:parmi-olson', 'person', 'Parmi Olson'), ('p:parmy-olson', 'person', 'Parmy Olson'),
      ('p:p-olson', 'person', 'P Olson'), ('p:x', 'person', 'X');
    insert into entity_aliases (entity_id, alias, mode) values ('p:parmi-olson', 'Parmi Olson', 'word_ci'),
      ('p:parmy-olson', 'Parmy Olson', 'word_ci'), ('p:p-olson', 'P Olson', 'word_ci'), ('p:x', 'Mister X', 'word_ci');
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values
      ('entity', 'p:p-olson', 'alias_of', 'entity', 'p:parmi-olson'), ('entity', 'p:parmi-olson', 'alias_of', 'entity', 'p:parmy-olson');
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, retracted_at) values ('entity', 'p:x', 'alias_of', 'entity', 'p:parmy-olson', now());
  `);
  const match = buildMatcher(await loadAliases(db));
  assert.deepEqual(match('Parmi Olson and P Olson said'), [{ entity_id: 'p:parmy-olson', alias: 'Parmi Olson' }]);
  assert.deepEqual(match('Mister X'), [{ entity_id: 'p:x', alias: 'Mister X' }]);
  assert.equal(await canonical(db, 'p:p-olson'), 'p:parmy-olson');
  assert.equal(await canonical(db, 'p:x'), 'p:x');
}));

test('preferXStocks gives a company name to its xStock, not the Ondo wrapper', () => {
  const coin = (id: string, name: string, symbol: string) => assetEntity({ id, name, symbol, market_cap_rank: null });
  const [ondo, x, onlyOndo] = preferXStocks([
    coin('anthropic-ondo-tokenized-stock', 'Anthropic (Ondo Tokenized Stock)', 'anton'),
    coin('anthropic-xstock', 'Anthropic xStock', 'antx'),
    coin('micron-technology-ondo-tokenized-stock', 'Micron Technology (Ondo Tokenized Stock)', 'muon'),
  ]);
  const names = (e: typeof x) => e.aliases.map((a) => a.alias).sort();
  assert.deepEqual(names(ondo), ['$ANTON', 'ANTON']);
  assert.deepEqual(names(x), ['$ANTX', 'ANTX', 'Anthropic', 'Anthropic xStock']);
  assert.deepEqual(names(onlyOndo), ['$MUON', 'MUON', 'Micron Technology'], 'with no xStock the Ondo wrapper keeps the name');
});
