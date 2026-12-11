import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relabel, speakerFromQuote, stripTitles } from '../src/speakers.ts';

test('named turns carry the name and role, unnamed turns are unchanged', () => {
  const body = '[01:02 S2] Rates are on hold.\n[01:10 S3] For now.\n[01:15] Music.';
  const speakers = new Map([['S2', { name: 'Guy Johnson', role: 'Bloomberg anchor' }], ['S5', { name: 'Anna Edwards', role: null }]]);
  assert.equal(relabel(body, speakers), '[01:02 S2 = Guy Johnson, Bloomberg anchor] Rates are on hold.\n[01:10 S3] For now.\n[01:15] Music.');
  assert.equal(relabel('[00:04 S5] Hello.', speakers), '[00:04 S5 = Anna Edwards] Hello.');
});

test('the speaker label is the turn holding the quote, or where a straddling quote starts', () => {
  const body = '[00:00 S1] Michael Saylor joins us now from the Strategy offices in Virginia.\n[00:04 S2] We bought more bitcoin this week.';
  assert.deepEqual(speakerFromQuote(body, 'We bought more bitcoin this week.'), { speaker: 'S2', offset: 4 });
  assert.deepEqual(speakerFromQuote(body, 'joins us now from the Strategy offices in Virginia. We bought more bitcoin'), { speaker: 'S1', offset: 0 });
  assert.equal(speakerFromQuote(body, 'nothing like this'), null);
});

// Same cases as web/lib/format.test.ts, so the two speakerFromQuote copies cannot drift.
test('speakerFromQuote matches the web helper on its cases', () => {
  const body = [
    '[00:00 S1] did, and Putin wants to take advantage there.',
    '[00:02 S2] Compared to the start of the war, Russia has   significantly increased missile attacks.',
    '[01:05 S3] We’re raising the target to $150,000 by year end.',
    '[02:10] Untagged line about ETF flows reaching $1 billion.',
  ].join('\n');
  assert.deepEqual(speakerFromQuote(body, 'russia has significantly INCREASED missile attacks'), { speaker: 'S2', offset: 2 });
  assert.deepEqual(speakerFromQuote(body, "we're raising the target to $150,000"), { speaker: 'S3', offset: 65 });
  assert.deepEqual(
    speakerFromQuote(body, "Compared to the start of the war, Russia has significantly increased missile attacks. We're raising"),
    { speaker: 'S2', offset: 2 },
  );
  assert.deepEqual(speakerFromQuote(body, 'ETF flows reaching $1 billion'), { speaker: null, offset: 130 });
  assert.equal(speakerFromQuote('plain body without tags', 'plain body'), null);
});

test('stripTitles drops leading titles but never the last word', () => {
  assert.equal(stripTitles('Dr. Lisa Cook'), 'Lisa Cook');
  assert.equal(stripTitles('Vice President Kamala Harris'), 'Kamala Harris');
  assert.equal(stripTitles('  Mr  Wong '), 'Wong');
  assert.equal(stripTitles('Prime'), 'Prime');
  assert.equal(stripTitles('Lisa Cook'), 'Lisa Cook');
  assert.equal(stripTitles('Rep. Jason Crow (D)'), 'Jason Crow');
  assert.equal(stripTitles('Sen. Ted Cruz (R-TX)'), 'Ted Cruz');
});
