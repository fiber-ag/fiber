import { test } from 'node:test';
import assert from 'node:assert/strict';
import { articleParagraphs, fetchArticleText, ogImage, type Page } from '../src/images.ts';
import { withSchema } from './schema.ts';

const page = 'https://news.example.com/2026/12/story';

test('reads og:image, resolving relative paths and decoding entities', () => {
  assert.equal(ogImage('<meta property="og:image" content="/img/a.jpg?w=1&amp;h=2">', page), 'https://news.example.com/img/a.jpg?w=1&h=2');
  assert.equal(ogImage(`<meta content='https://cdn.example.com/b.png' property='og:image' />`, page), 'https://cdn.example.com/b.png');
});

test('prefers og:image over twitter:image, and falls back to it', () => {
  const both = '<meta name="twitter:image" content="https://cdn.example.com/t.jpg"><meta property="og:image" content="https://cdn.example.com/o.jpg">';
  assert.equal(ogImage(both, page), 'https://cdn.example.com/o.jpg');
  assert.equal(ogImage('<meta name="twitter:image" content="https://cdn.example.com/t.jpg">', page), 'https://cdn.example.com/t.jpg');
});

test('skips site logos and insecure images, and returns null when nothing fits', () => {
  assert.equal(ogImage('<meta property="og:image" content="https://image.example.com/images/logo1.jpg">', page), null);
  assert.equal(ogImage('<meta property="og:image" content="http://cdn.example.com/a.jpg">', page), null);
  assert.equal(ogImage('<title>No meta here</title>', page), null);
});

test('article paragraphs come from <article> when present, without scripts, short fragments or repeats', () => {
  const long = (w: string) => `${w} `.repeat(20).trim();
  const html = `<nav><p>${long('menu')}</p></nav>
    <p>${long('outside')}</p>
    <article><h1>Title</h1><p>Short byline</p><p>${long('first')}</p><script>var x = "<p>${long('script')}</p>";</script>
    <p>${long('second')} &amp; <a href="#">more</a></p><p>${long('first')}</p></article>`;
  assert.deepEqual(articleParagraphs(html), [long('first'), `${long('second')} & more`]);
});

test('without an <article>, every long <p> on the page counts', () => {
  const p = 'A paragraph long enough to read as part of the story rather than a caption or a byline.';
  assert.deepEqual(articleParagraphs(`<div><p>${p}</p><p>tiny</p></div>`), [p]);
});

test('fetchArticleText fills article_text for short triaged-in items', () => withSchema('images_article_text', async (db) => {
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('s-rss', 'rss', 'https://example.com/feed', 1),
      ('s-cg', 'coingecko', 'https://example.com/cg', 1),
      ('s-tg', 'telegram', 'https://t.me/example', 1)`);
  await db.query(`
    insert into items (id, source_id, url, title, body, triage) values
      ('in-short', 's-rss', 'https://example.com/in-short', 'Headline', $1, 'in'),
      ('cg-short', 's-cg', 'https://example.com/cg-short', 'CG Headline', $1, 'in'),
      ('out-short', 's-rss', 'https://example.com/out-short', 'Triaged out', $1, 'out'),
      ('in-long', 's-rss', 'https://example.com/in-long', 'Already full', $2, 'in'),
      ('tg-short', 's-tg', 'https://t.me/example/1', 'Telegram post', $1, 'in')`,
    ['h'.repeat(120), 'l'.repeat(800)]);
  const seen: string[] = [];
  const fakeLookUp = async (url: string): Promise<Page> => {
    seen.push(url);
    return { outcome: 'found', text: 'x'.repeat(900), image: null };
  };
  const r = await fetchArticleText(db, { lookUp: fakeLookUp });
  assert.deepEqual(r, { checked: 2, found: 2, none: 0, retry: 0 });
  assert.deepEqual(seen.sort(), ['https://example.com/cg-short', 'https://example.com/in-short']);
  const rows = (await db.query(`select id, length(article_text) as len, image_checked_at is not null as checked from items order by id`)).rows;
  assert.deepEqual(rows, [
    { id: 'cg-short', len: 900, checked: true },
    { id: 'in-long', len: null, checked: false },
    { id: 'in-short', len: 900, checked: true },
    { id: 'out-short', len: null, checked: false },
    { id: 'tg-short', len: null, checked: false },
  ]);
  // Already-checked items are not fetched again.
  assert.deepEqual(await fetchArticleText(db, { lookUp: fakeLookUp }), { checked: 0, found: 0, none: 0, retry: 0 });
}));

test('fetchArticleText respects maxAgeDays and leaves retry outcomes unchecked', () => withSchema('images_article_text_opts', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1)`);
  await db.query(`
    insert into items (id, source_id, url, title, body, published_at, triage) values
      ('fresh', 's-rss', 'https://example.com/fresh', 'Fresh', $1, now() - interval '1 day', 'in'),
      ('stale', 's-rss', 'https://example.com/stale', 'Stale', $1, now() - interval '30 days', 'in')`,
    ['h'.repeat(120)]);
  const seen: string[] = [];
  const r = await fetchArticleText(db, {
    maxAgeDays: 7,
    lookUp: async (url) => {
      seen.push(url);
      return { outcome: 'retry', image: null, text: null };
    },
  });
  assert.deepEqual(r, { checked: 1, found: 0, none: 0, retry: 1 });
  assert.deepEqual(seen, ['https://example.com/fresh']);
  const { rows } = await db.query(`select id, image_checked_at is not null as checked from items order by id`);
  assert.deepEqual(rows, [{ id: 'fresh', checked: false }, { id: 'stale', checked: false }]);
}));
