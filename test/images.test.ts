import { test } from 'node:test';
import assert from 'node:assert/strict';
import { articleParagraphs, ogImage } from '../src/images.ts';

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
