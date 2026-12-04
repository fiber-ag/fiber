import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMatcher, withPublisher } from '../src/triage.ts';
import type { AliasRow } from '../src/registry.ts';

const rows: AliasRow[] = [
  { entity_id: 'cg:solana', alias: 'Solana', mode: 'word_ci' },
  { entity_id: 'cg:solana', alias: 'SOL', mode: 'exact_cs' },
  { entity_id: 'cg:solana', alias: '$SOL', mode: 'exact_cs' },
  { entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' },
  { entity_id: 'cg:bitcoin', alias: 'BTC', mode: 'exact_cs' },
  { entity_id: 'cg:sun-token', alias: 'Sun Token', mode: 'word_ci' },
  { entity_id: 'cg:sun-token', alias: '$SUN', mode: 'exact_cs' },
  { entity_id: 'cg:official-trump', alias: 'Official Trump', mode: 'word_ci' },
  { entity_id: 'cg:official-trump', alias: '$TRUMP', mode: 'exact_cs' },
  { entity_id: 'p:donald-trump', alias: 'Donald Trump', mode: 'word_ci' },
  { entity_id: 'p:donald-trump', alias: 'Trump', mode: 'word_ci' },
  { entity_id: 'p:michael-saylor', alias: 'Saylor', mode: 'word_ci' },
  { entity_id: 'o:strategy', alias: 'MicroStrategy', mode: 'word_ci' },
  { entity_id: 'o:strategy', alias: 'Strategy', mode: 'exact_cs' },
];
const match = buildMatcher(rows);
const ids = (text: string) => match(text).map((m) => m.entity_id).sort();

test('symbol and name of one asset yield a single mention', () => {
  assert.deepEqual(match('SOL rallies as Solana ETF nears'), [{ entity_id: 'cg:solana', alias: 'Solana' }]);
});

test('ordinary words do not match', () => {
  assert.deepEqual(ids('the sun rose'), []);
  assert.deepEqual(ids('a consolidation strategy for sol holders'), []);
});

test('$TRUMP is the memecoin, bare Trump is the person', () => {
  assert.deepEqual(ids('$TRUMP pumps'), ['cg:official-trump']);
  assert.deepEqual(ids('Trump said'), ['p:donald-trump']);
});

test('possessive surname, capitalised org and lowercase asset name', () => {
  assert.deepEqual(ids("Saylor's Strategy buys more bitcoin"), ['cg:bitcoin', 'o:strategy', 'p:michael-saylor']);
});

test('aliases need word boundaries', () => {
  assert.deepEqual(ids('BTCUSD and Solanas and TrumpCoin'), []);
});

test('a publisher feed mentions its publisher even when the text does not name it', () => {
  const fed = buildMatcher([...rows, { entity_id: 'o:federal-reserve', alias: 'Federal Reserve', mode: 'word_ci' }]);
  const fromFed = withPublisher(fed, 'o:federal-reserve', 'fed-press');
  assert.deepEqual(fromFed('Bank rate held; Bitcoin flat'), [
    { entity_id: 'o:federal-reserve', alias: 'source:fed-press' },
    { entity_id: 'cg:bitcoin', alias: 'Bitcoin' },
  ]);
  assert.deepEqual(fromFed('Federal Reserve issues FOMC statement'), [{ entity_id: 'o:federal-reserve', alias: 'Federal Reserve' }]);
});
