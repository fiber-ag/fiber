import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchTokenizedStock, matchUsTreasuryEntity, verifyOrgTradableViaCoinGecko } from '../src/tradable.ts';
import type { AgentTool } from '../src/tools/types.ts';

const SEARCH = [
  { id: 'nvidia-coinbase-tokenized-stock', name: 'NVIDIA (Coinbase Tokenized Stock)', symbol: 'NVDA' },
  { id: 'coinbase-xstock', name: 'Coinbase xStock', symbol: 'COINX' },
  { id: 'nvidia-xstock', name: 'NVIDIA xStock', symbol: 'NVDAX' },
  { id: 'nvidia-ondo-tokenized-stock', name: 'NVIDIA (Ondo Tokenized Stock)', symbol: 'NVDAON' },
  { id: 'jpmorgan-chase-xstock', name: 'JPMorgan Chase xStock', symbol: 'JPMX' },
  { id: 'end-federal-reserve', name: 'End Federal Reserve', symbol: 'EFR' },
  { id: 'securitize-tokenized-fund', name: 'Securitize Tokenized Fund', symbol: 'STF' },
];

test('matchTokenizedStock finds the backed stock of the named company only', () => {
  assert.deepEqual(matchTokenizedStock('Nvidia', SEARCH), { coingecko_id: 'nvidia-xstock', symbol: 'NVDAX' });
  assert.deepEqual(matchTokenizedStock('Coinbase', SEARCH), { coingecko_id: 'coinbase-xstock', symbol: 'COINX' }, 'NVIDIA (Coinbase Tokenized Stock) is NVIDIA');
  assert.deepEqual(matchTokenizedStock('JPMorgan', SEARCH), { coingecko_id: 'jpmorgan-chase-xstock', symbol: 'JPMX' });
  assert.deepEqual(matchTokenizedStock('NVIDIA Corp.', SEARCH)?.coingecko_id, 'nvidia-xstock', 'legal suffixes are ignored');
  assert.equal(matchTokenizedStock('Federal Reserve', SEARCH), null);
  assert.equal(matchTokenizedStock('SEC', SEARCH), null);
  assert.equal(matchTokenizedStock('N', [{ id: 'n-xstock', name: 'N xStock' }]), null, 'a one-letter name matches nothing');
  assert.equal(matchTokenizedStock('GE', [{ id: 'ge-aerospace-xstock', name: 'GE Aerospace xStock' }]), null, 'a short name needs an exact match');
});

const ENTITIES = [
  { id: 'metaplanet', name: 'Metaplanet', symbol: '3350.T' },
  { id: 'defi-technologies', name: 'DeFi Technologies', symbol: 'DEFI.V' },
  { id: 'spacex', name: 'SpaceX', symbol: 'SPCX' },
  { id: 'strategy', name: 'Strategy', symbol: 'MSTR.US' },
];

test('matchUsTreasuryEntity takes only a .US listing', () => {
  assert.deepEqual(matchUsTreasuryEntity('Strategy Inc', ENTITIES), { us_ticker: 'MSTR', coingecko_treasury_id: 'strategy' });
  assert.equal(matchUsTreasuryEntity('Metaplanet', ENTITIES), null);
  assert.equal(matchUsTreasuryEntity('DeFi Technologies', ENTITIES), null);
  assert.equal(matchUsTreasuryEntity('SpaceX', ENTITIES), null);
});

const tool = (out: unknown): AgentTool => ({ name: 't', description: '', input_schema: {}, execute: async () => { if (out instanceof Error) throw out; return out; } });

test('verifyOrgTradableViaCoinGecko tries tokenized stocks, then US treasury listings, and fails closed', async () => {
  const tools = { search: tool({ coins: SEARCH }), entitiesList: tool(ENTITIES) };
  assert.deepEqual(await verifyOrgTradableViaCoinGecko({ id: 'o:nvidia', name: 'Nvidia' }, tools), { coingecko_stock_id: 'nvidia-xstock' });
  assert.deepEqual(await verifyOrgTradableViaCoinGecko({ id: 'o:strategy', name: 'Strategy' }, tools), { us_ticker: 'MSTR' });
  assert.equal(await verifyOrgTradableViaCoinGecko({ id: 'o:sec', name: 'SEC' }, tools), null);
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await verifyOrgTradableViaCoinGecko({ id: 'o:nvidia', name: 'Nvidia' }, { search: tool(new Error('COINGECKO_API_KEY is not set')) }), null);
  } finally {
    console.log = log;
  }
});
