import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNews, treasurySignal } from '../src/coingecko.ts';

test('a treasury buy becomes a bullish announcement quoting the filing numbers', () => {
  const s = treasurySignal(
    { entity_id: 'o:strategy', name: 'Strategy', treasury_id: 'strategy' },
    { entity_id: 'cg:bitcoin', symbol: 'BTC' },
    {
      date: 1795996800000,
      source_url: 'https://example.com/form-8-k.pdf',
      coin_id: 'bitcoin',
      type: 'buy',
      holding_net_change: 1195,
      transaction_value_usd: 71511190,
      holding_balance: 852500,
      average_entry_value_usd: 59842,
    },
  );
  assert.equal(s.statement, 'Strategy bought 1,195 BTC for $71.5M, bringing its holdings to 852,500 BTC.');
  assert.equal(s.quote, '+1,195 BTC at $59,842; balance 852,500 BTC');
  assert.equal(s.item.body, s.quote);
  assert.equal(s.item.title, 'Strategy buys 1,195 BTC');
  assert.equal(s.polarity, 'bullish');
  assert.equal(s.major, false);
  assert.deepEqual(s.entities, [
    { entity_id: 'o:strategy', role: 'subject' },
    { entity_id: 'cg:bitcoin', role: 'mentioned' },
  ]);
});

test('a large sale of an untracked coin is a major bearish signal with only the company tagged', () => {
  const s = treasurySignal(
    { entity_id: 'o:metaplanet', name: 'Metaplanet', treasury_id: 'metaplanet' },
    null,
    {
      date: 1795996800000,
      source_url: 'https://example.com/filing',
      coin_id: 'some-coin',
      type: 'sell',
      holding_net_change: -6600,
      transaction_value_usd: 340000000,
      holding_balance: 37400,
      average_entry_value_usd: null,
    },
  );
  assert.equal(s.statement, 'Metaplanet sold 6,600 SOME-COIN for $340.0M, bringing its holdings to 37,400 SOME-COIN.');
  assert.equal(s.polarity, 'bearish');
  assert.equal(s.major, true);
  assert.deepEqual(s.entities, [{ entity_id: 'o:metaplanet', role: 'subject' }]);
});

test('news rows become feed items with canonical urls and no body', () => {
  const items = parseNews([
    {
      title: 'Metaplanet drops 100,000 Bitcoin target',
      url: 'https://en.coin-turk.com/metaplanet-drops/?utm_source=rss&utm_medium=rss',
      posted_at: '2026-12-04T08:40:31Z',
      source_name: 'COINTURK NEWS',
    },
    { title: '', url: 'https://example.com/untitled', posted_at: '2026-12-04T08:00:00Z', source_name: 'X' },
  ]);
  assert.deepEqual(items, [
    {
      url: 'https://en.coin-turk.com/metaplanet-drops',
      title: 'Metaplanet drops 100,000 Bitcoin target',
      body: '',
      published_at: new Date('2026-12-04T08:40:31Z'),
    },
  ]);
});
