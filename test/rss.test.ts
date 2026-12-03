import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalUrl, cleanText, itemId, parseFeed } from '../src/rss.ts';

test('parses a saved cointelegraph feed into clean items', () => {
  const items = parseFeed(readFileSync(new URL('fixtures/cointelegraph.xml', import.meta.url), 'utf8'));
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    url: 'https://cointelegraph.com/news/sky-co-founder-steps-down-foundation-director-liquidity-crisis',
    title: 'Sky co-founder resigns as foundation director after liquidity crunch',
    body: 'Rune Christensen is moving into an advisory role after acknowledging that his borrowing made it harder for depositors to withdraw funds.',
    published_at: new Date('2026-12-03T14:19:39Z'),
  });
  assert.equal(items[2].title, 'Here’s what happened in crypto today');
});

test('strips html and decodes entities', () => {
  assert.equal(cleanText('<p>What&#039;s &amp; <b>new</b>&nbsp;here &#x2014; ok</p>'), "What's & new here — ok");
});

test('urls differing in utm params, fragment, host case and trailing slash share one id', () => {
  const a = 'https://CoinTelegraph.com/news/foo/?utm_source=rss_feed&utm_medium=rss#top';
  const b = 'https://cointelegraph.com/news/foo';
  assert.equal(canonicalUrl(a), 'https://cointelegraph.com/news/foo');
  assert.equal(itemId(a), itemId(b));
  assert.equal(itemId(b), 'e38df4c73ab1ed4d1f16807a4db7480d0d260dfe20a7f52ad8dc27af217453f2');
  assert.notEqual(itemId('https://cointelegraph.com/news/foo?id=1'), itemId(b));
});
