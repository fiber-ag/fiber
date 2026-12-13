import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assetEntity, canonical, companiesOfWrappers, dedupeAssetAliases, heldEntities, holderEntity, isTradable, loadAliases, loadHandWritten, retireMissingSources } from '../src/registry.ts';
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
  const topicMarkets = topics.map((t) => t.meta.market);
  assert.equal(new Set(topicMarkets).size, topics.length, 'each topic has a distinct market key');
  for (const m of MACRO_MARKETS) assert.ok(topicMarkets.includes(m), `macro market ${m} has a topic entity`);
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

test('a stock wrapper gives its bare company name to an org, so a company mention resolves to the company', () => {
  const coin = (id: string, name: string, symbol: string) => assetEntity({ id, name, symbol, market_cap_rank: null });
  const ondo = coin('anthropic-ondo-tokenized-stock', 'Anthropic (Ondo Tokenized Stock)', 'anton');
  const x = coin('anthropic-xstock', 'Anthropic xStock', 'antx');
  x.meta.platforms = { solana: 'XsAnt' };
  const preIpo = coin('openai-republic-pre-ipo', 'OpenAI', 'preopai');
  const mstr = coin('microstrategy-ondo-tokenized-stock', 'MicroStrategy (Ondo Tokenized Stock)', 'mstron');
  const bstock = coin('nvidia-bstocks', 'NVIDIA', 'nvdab');
  const orgs = companiesOfWrappers([ondo, x, preIpo, mstr, bstock], new Map([['microstrategy', { id: 'o:strategy', type: 'org', name: 'Strategy', meta: {}, aliases: [] }]]));
  const names = (e: { aliases: { alias: string }[] }) => e.aliases.map((a) => a.alias).sort();
  assert.deepEqual(names(ondo), ['$ANTON', 'ANTON']);
  assert.deepEqual(names(x), ['$ANTX', 'ANTX', 'Anthropic xStock'], 'the xStock is named only as the instrument');
  assert.deepEqual(names(preIpo), ['$PREOPAI', 'PREOPAI']);
  assert.deepEqual(names(mstr), ['$MSTRON', 'MSTRON'], 'a name another entity holds is dropped, not duplicated');
  assert.deepEqual(names(bstock), ['$NVDAB', 'NVDAB']);
  assert.deepEqual(orgs, [
    { id: 'o:anthropic', type: 'org', name: 'Anthropic', meta: { coingecko_stock_id: 'anthropic-xstock' }, aliases: [{ alias: 'Anthropic', mode: 'word_ci' }] },
    { id: 'o:openai', type: 'org', name: 'OpenAI', meta: {}, aliases: [{ alias: 'OpenAI', mode: 'word_ci' }] },
    { id: 'o:nvidia', type: 'org', name: 'NVIDIA', meta: {}, aliases: [{ alias: 'NVIDIA', mode: 'word_ci' }] },
  ]);
});

test('an xStock prices the company another entity already holds, and an xStock-only company gets its org', () => {
  const coin = (id: string, name: string, symbol: string) => assetEntity({ id, name, symbol, market_cap_rank: null });
  const onSolana = (e: ReturnType<typeof coin>) => Object.assign(e, { meta: { ...e.meta, platforms: { solana: 'Xs' + e.meta.symbol } } });
  const tslaOndo = coin('tesla-ondo-tokenized-stock', 'Tesla (Ondo Tokenized Stock)', 'tslaon');
  const tslaX = onSolana(coin('tesla-xstock', 'Tesla xStock', 'tslax'));
  const appleX = onSolana(coin('apple-xstock', 'Apple xStock', 'aaplx'));
  const coinX = onSolana(coin('coinbase-xstock', 'Coinbase xStock', 'coinx'));
  const offSolana = coin('amazon-xstock', 'Amazon xStock', 'amznx');
  const tesla = { id: 'o:tesla', type: 'org' as const, name: 'Tesla', meta: { us_ticker: 'TSLA' } as Record<string, unknown>, aliases: [{ alias: 'Tesla', mode: 'exact_cs' as const }] };
  const coinbase = { id: 'o:coinbase', type: 'org' as const, name: 'Coinbase', meta: {} as Record<string, unknown>, aliases: [{ alias: 'Coinbase', mode: 'word_ci' as const }] };
  const orgs = companiesOfWrappers([tslaOndo, tslaX, appleX, coinX, offSolana], new Map([['tesla', tesla], ['coinbase', coinbase]]));
  assert.deepEqual(tesla.meta, { us_ticker: 'TSLA', coingecko_stock_id: 'tesla-xstock' });
  assert.deepEqual(coinbase.meta, { coingecko_stock_id: 'coinbase-xstock' });
  assert.deepEqual(orgs, [
    { id: 'o:apple', type: 'org', name: 'Apple', meta: { coingecko_stock_id: 'apple-xstock' }, aliases: [{ alias: 'Apple', mode: 'word_ci' }] },
  ]);
});

test('an xStock for a treasury company whose org id is taken merges into that org instead of writing it twice', () => {
  const block = holderEntity({ id: 'block', symbol: 'XYZ.US', name: 'Block, Inc.', country: 'US' });
  const x = assetEntity({ id: 'block-xstock', name: 'Block xStock', symbol: 'xyzx', market_cap_rank: null });
  x.meta.platforms = { solana: 'XsBlock' };
  const orgs = companiesOfWrappers([x], heldEntities([block]));
  const rows = [...orgs, block].filter((e) => e.id === 'o:block');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].meta.coingecko_stock_id, 'block-xstock');
});

test('a shared ticker stays with the native coin whatever the ranks say', () => {
  const tron = assetEntity({ id: 'tron', name: 'TRON', symbol: 'trx', market_cap_rank: 900 });
  const bridged = assetEntity({ id: 'solana-bridged-trx-solana', name: 'Solana Bridged TRX', symbol: 'trx', market_cap_rank: 10 });
  const zcash = assetEntity({ id: 'zcash', name: 'Zcash', symbol: 'zec', market_cap_rank: null });
  const omni = assetEntity({ id: 'omnibridge-bridged-zcash-solana', name: 'OmniBridge Bridged Zcash', symbol: 'zec', market_cap_rank: 50 });
  const sol = assetEntity({ id: 'solana', name: 'Solana', symbol: 'sol', market_cap_rank: null });
  const wsol = assetEntity({ id: 'wrapped-solana', name: 'Wrapped SOL', symbol: 'sol', market_cap_rank: 5 });
  dedupeAssetAliases([bridged, tron, omni, zcash, wsol, sol]);
  const names = (e: typeof tron) => e.aliases.map((a) => a.alias).sort();
  assert.deepEqual(names(tron), ['$TRX', 'TRON', 'TRX']);
  assert.deepEqual(names(bridged), ['Solana Bridged TRX']);
  assert.deepEqual(names(zcash), ['$ZEC', 'ZEC', 'Zcash']);
  assert.deepEqual(names(omni), ['OmniBridge Bridged Zcash']);
  assert.deepEqual(names(sol), ['$SOL', 'SOL', 'Solana']);
  assert.deepEqual(names(wsol), ['Wrapped SOL']);
});

test('an alias two assets share stays with the better-ranked one, so a bridged copy never takes the native ticker', () => {
  const tron = assetEntity({ id: 'tron', name: 'TRON', symbol: 'trx', market_cap_rank: 10 });
  const bridged = assetEntity({ id: 'solana-bridged-trx-solana', name: 'Solana Bridged TRX', symbol: 'trx', market_cap_rank: null });
  const hype = assetEntity({ id: 'hyperliquid', name: 'Hyperliquid', symbol: 'hype', market_cap_rank: 12 });
  const wormhole = assetEntity({ id: 'wormhole-bridged-hype', name: 'Wormhole Bridged HYPE', symbol: 'hype', market_cap_rank: 900 });
  dedupeAssetAliases([bridged, tron, wormhole, hype]);
  const names = (e: typeof tron) => e.aliases.map((a) => a.alias).sort();
  assert.deepEqual(names(tron), ['$TRX', 'TRON', 'TRX']);
  assert.deepEqual(names(bridged), ['Solana Bridged TRX']);
  assert.deepEqual(names(hype), ['$HYPE', 'HYPE', 'Hyperliquid']);
  assert.deepEqual(names(wormhole), ['Wormhole Bridged HYPE']);
});

test('seed retires sources missing from the registry and revives them when listed again', () => withSchema('retire', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('a', 'rss', 'https://a', 1), ('b', 'rss', 'https://b', 1)`);
  await retireMissingSources(db, ['a']);
  const first = (await db.query(`select id, retired_at from sources order by id`)).rows;
  assert.equal(first[0].retired_at, null);
  assert.ok(first[1].retired_at instanceof Date, 'b retired');
  await retireMissingSources(db, ['a']);
  const again = (await db.query(`select retired_at from sources where id = 'b'`)).rows[0];
  assert.equal(again.retired_at.getTime(), first[1].retired_at.getTime(), 'retire time is kept on re-seed');
  await retireMissingSources(db, ['a', 'b']);
  // Only this test's own sources: migration 046 files a youtube-links source, which the real registry lists.
  assert.deepEqual((await db.query(`select id from sources where retired_at is not null and id in ('a', 'b')`)).rows, []);
}));
