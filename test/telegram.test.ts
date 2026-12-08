import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseChannel } from '../src/telegram.ts';

test('parses a saved WatcherGuru channel page into one item per post, without the footer', () => {
  const items = parseChannel(readFileSync(new URL('fixtures/telegram-watcherguru.html', import.meta.url), 'utf8'));
  assert.equal(items.length, 3);
  assert.deepEqual(items[2], {
    url: 'https://t.me/WatcherGuru/16634',
    title: '🇨🇳 China records $117,539,000,000 trade surplus in November, below expectations.',
    body: 'JUST IN: 🇨🇳 China records $117,539,000,000 trade surplus in November, below expectations.',
    published_at: new Date('2026-12-08T02:44:01Z'),
  });
  for (const i of items) assert.doesNotMatch(i.body, /@WatcherGuru|Source: WG/);
});
