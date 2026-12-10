import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchTokenizedStocks, matchUsTreasuryEntity, verifyOrgTradableViaCoinGecko } from '../src/tradable.ts';
import type { AgentTool } from '../src/tools/types.ts';

const SEARCH = [
  { id: 'nvidia-coinbase-tokenized-stock', name: 'NVIDIA (Coinbase Tokenized Stock)', symbol: 'NVDA' },
  { id: 'coinbase-xstock', name: 'Coinbase xStock', symbol: 'COINX' },
  { id: 'nvidia-xstock', name: 'NVIDIA xStock', symbol: 'NVDAX' },
  { id: 'nvidia-ondo-tokenized-stock', name: 'NVIDIA (Ondo Tokenized Stock)', symbol: 'NVDAON' },
  { id: 'tesla-bstocks', name: 'Tesla (bStocks Tokenized Stock)', symbol: 'TSLAB' },
  { id: 'tesla-ondo-tokenized-stock', name: 'Tesla (Ondo Tokenized Stock)', symbol: 'TSLAON' },
  { id: 'jpmorgan-chase-xstock', name: 'JPMorgan Chase xStock', symbol: 'JPMX' },
  { id: 'end-federal-reserve', name: 'End Federal Reserve', symbol: 'EFR' },
  { id: 'securitize-tokenized-fund', name: 'Securitize Tokenized Fund', symbol: 'STF' },
];

const ids = (org: string, coins = SEARCH) => matchTokenizedStocks(org, coins).map((c) => c.coingecko_id);

test('matchTokenizedStocks finds the backed stocks of the named company only, xStocks first', () => {
  assert.deepEqual(ids('Nvidia'), ['nvidia-xstock', 'nvidia-ondo-tokenized-stock']);
  assert.deepEqual(matchTokenizedStocks('Coinbase', SEARCH), [{ coingecko_id: 'coinbase-xstock', symbol: 'COINX' }], 'NVIDIA (Coinbase Tokenized Stock) is NVIDIA');
  assert.deepEqual(ids('JPMorgan'), ['jpmorgan-chase-xstock']);
  assert.deepEqual(ids('NVIDIA Corp.')[0], 'nvidia-xstock', 'legal suffixes are ignored');
  assert.deepEqual(ids('Tesla'), ['tesla-bstocks', 'tesla-ondo-tokenized-stock']);
  assert.deepEqual(ids('Federal Reserve'), []);
  assert.deepEqual(ids('SEC'), []);
  assert.deepEqual(ids('N', [{ id: 'n-xstock', name: 'N xStock' }]), [], 'a one-letter name matches nothing');
  assert.deepEqual(ids('GE', [{ id: 'ge-aerospace-xstock', name: 'GE Aerospace xStock' }]), [], 'a short name needs an exact match');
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
// CoinGecko's chains per coin: bStocks sit on BNB Chain only, xStocks and Ondo also on Solana.
const PLATFORMS: Record<string, Record<string, string>> = {
  'nvidia-xstock': { solana: 'Xsc9qvGR', ethereum: '0x1' },
  'nvidia-ondo-tokenized-stock': { solana: 'ondoNVDA', ethereum: '0x2' },
  'tesla-bstocks': { 'binance-smart-chain': '0x3' },
  'tesla-ondo-tokenized-stock': { solana: 'ondoTSLA' },
  'jpmorgan-chase-xstock': { ethereum: '0x4' },
};
const detail: AgentTool = { name: 'd', description: '', input_schema: {}, execute: async (a) => ({ platforms: PLATFORMS[String(a.id)] ?? {} }) };

test('verifyOrgTradableViaCoinGecko tries tokenized stocks, then US treasury listings, and fails closed', async () => {
  const tools = { search: tool({ coins: SEARCH }), detail, entitiesList: tool(ENTITIES) };
  assert.deepEqual(await verifyOrgTradableViaCoinGecko({ id: 'o:nvidia', name: 'Nvidia' }, tools), { coingecko_stock_id: 'nvidia-xstock' });
  assert.deepEqual(await verifyOrgTradableViaCoinGecko({ id: 'o:tesla', name: 'Tesla' }, tools), { coingecko_stock_id: 'tesla-ondo-tokenized-stock' }, 'the BNB-only bStock is skipped for the Solana one');
  assert.equal(await verifyOrgTradableViaCoinGecko({ id: 'o:jpmorgan', name: 'JPMorgan' }, tools), null, 'a stock with no Solana mint is not tradable');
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
