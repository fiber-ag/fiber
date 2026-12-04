import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNews, treasurySignal } from '../src/coingecko.ts';

test('a reported rise in holdings is worded neutrally, dated as a balance, and carries no quote', () => {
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
  assert.equal(s.statement, 'Strategy reported holdings rose by 1,195 BTC to 852,500 BTC as of 2026-11-30 (reported value $71.5M).');
  assert.equal(s.quote, '', 'a generated line is not speech');
  assert.equal(s.item.body, 'Reported balance 852,500 BTC as of 2026-11-30; change +1,195 BTC; reported value $71.5M; reported average price $59,842.');
  assert.equal(s.item.title, 'Strategy reported BTC holdings rose by 1,195');
  assert.equal(s.polarity, 'bullish');
  assert.equal(s.major, false);
  assert.deepEqual(s.entities, [
    { entity_id: 'o:strategy', role: 'subject' },
    { entity_id: 'cg:bitcoin', role: 'mentioned' },
  ]);
});

test('Forward Industries: a rise with no reported value never says bought', () => {
  const s = treasurySignal(
    { entity_id: 'o:forward-industries', name: 'Forward Industries', treasury_id: 'forward-industries' },
    { entity_id: 'cg:solana', symbol: 'SOL' },
    {
      date: 1794268800000,
      source_url: 'https://example.com/forward',
      coin_id: 'solana',
      type: 'buy',
      holding_net_change: 226396,
      transaction_value_usd: 0,
      holding_balance: 8727694,
      average_entry_value_usd: 0,
    },
  );
  assert.equal(s.statement, 'Forward Industries reported holdings rose by 226,396 SOL to 8,727,694 SOL as of 2026-11-10.');
  assert.equal(s.item.body, 'Reported balance 8,727,694 SOL as of 2026-11-10; change +226,396 SOL.');
  assert.doesNotMatch(`${s.statement} ${s.item.title} ${s.item.body}`, /\b(bought|buys|purchase)/i);
});

test('a large reported fall of an untracked coin is a major bearish signal with only the company tagged', () => {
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
  assert.equal(s.statement, 'Metaplanet reported holdings fell by 6,600 SOME-COIN to 37,400 SOME-COIN as of 2026-11-30 (reported value $340.0M).');
  assert.equal(s.item.title, 'Metaplanet reported SOME-COIN holdings fell by 6,600');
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
