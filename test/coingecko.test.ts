import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNews } from '../src/coingecko.ts';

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
