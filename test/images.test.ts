import { test } from 'node:test';
import assert from 'node:assert/strict';
import { articleParagraphs, fetchArticleText, filingDocUrl, ogImage, type Page } from '../src/images.ts';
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

test('a filing with no long <p> reads its innermost <div> blocks, as inline XBRL filings are laid out', () => {
  const p = 'The Notes will mature on January 15, 2035. Interest on the Notes will be paid semi-annually in arrears.';
  const html = `<div><div style="x"><span>${p}</span></div><div>&#160;</div><div>Item 8.01 Other Events and a second long enough line.</div></div>`;
  assert.deepEqual(articleParagraphs(html, true), [p]);
  assert.deepEqual(articleParagraphs(`<div><p>${p}</p><div>${p} Again, from a div that must not count.</div></div>`, true), [p]);
});

test('a filing\'s hidden inline XBRL header and display:none blocks are not read as its text', () => {
  const visible = 'Item 7.01 Regulation FD Disclosure. The Company issued a press release today.';
  const meta = 'dei:EntityCentralIndexKey 0000040533 dei:AmendmentFlag false dei:DocumentType 8-K '.repeat(5).slice(0, 400);
  const html = `<div style="display:none"><ix:header><ix:hidden><ix:nonNumeric name="dei:Meta">${meta}</ix:nonNumeric></ix:hidden></ix:header></div>
    <div style="DISPLAY: none;"><div>${meta}</div></div>
    <IX:HEADER>
      <div>${meta}</div>
    </IX:HEADER>
    <div><div>${visible}</div></div>`;
  assert.deepEqual(articleParagraphs(html, true), [visible]);
});

test('stripping hidden filing markup keeps visible text: comments, data-style and a spaced closing tag', () => {
  const visible = 'Item 8.01 Other Events. The Board declared a quarterly dividend of $0.25 per share payable in January.';
  const shown = 'The dividend is payable on January 15, 2027 to shareholders of record at the close of business on January 2.';
  const meta = 'dei:EntityCentralIndexKey 0000040533 dei:AmendmentFlag false dei:DocumentType 8-K '.repeat(5).slice(0, 400);
  const html = `<!-- generated: <ix:header> template --><div><div>${visible}</div></div>
    <div data-style="display:none"><div>${shown}</div></div>
    <ix:header><div>${meta}</div></IX:HEADER >`;
  assert.deepEqual(articleParagraphs(html, true), [visible, shown]);
});

const PAYWALL = `<div class="paywall"><div>Subscribe now to keep reading this article and get unlimited access to every story, newsletter and podcast we publish.</div>
  <div>Already a subscriber? Sign in to continue. Create a free account to read three articles a month and receive our daily briefing in your inbox.</div>
  <div>By signing up you agree to our Terms of Service and Privacy Policy and consent to receive marketing email from us and our partners.</div></div>`;

test('a publisher page with no <p> yields no article text, so paywall boilerplate never reads as the story', () => {
  assert.deepEqual(articleParagraphs(PAYWALL), []);
});

test('fetchArticleText reads <div> text only from an EDGAR filing reached through its index', () => withSchema('images_div_scope', async (db) => {
  const index = 'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/0000000001-26-000001-index.htm';
  const filing = 'The Company entered into a credit agreement on December 8, 2026 providing a revolving facility of $500 million.';
  const pages: Record<string, string> = {
    [index]: `<table><tr><td scope="row">1</td><td>8-K</td><td><a href="/ix?doc=/Archives/edgar/data/1/000000000126000001/f8k.htm">f8k.htm</a></td></tr></table>`,
    'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/f8k.htm': `<div><div>${filing}</div></div>`,
    'https://news.example.com/paywalled': PAYWALL,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL) => new Response(pages[String(u)] ?? '', { status: pages[String(u)] ? 200 : 404 })) as typeof fetch;
  try {
    await db.query(`insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1)`);
    await db.query(`insert into items (id, source_id, url, title, body, triage) values
      ('sec', 's-rss', $1, '8-K', 'short', 'in'), ('pub', 's-rss', 'https://news.example.com/paywalled', 'Story', 'short', 'in')`, [index]);
    await fetchArticleText(db, { concurrency: 1 });
  } finally {
    globalThis.fetch = realFetch;
  }
  const { rows } = await db.query(`select id, article_text from items order by id`);
  assert.deepEqual(rows, [{ id: 'pub', article_text: null }, { id: 'sec', article_text: filing }]);
}));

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

test('an EDGAR filing index points to its primary document, unwrapping the inline XBRL viewer', () => {
  const index = 'https://www.sec.gov/Archives/edgar/data/40533/000119312526488476/0001193125-26-488476-index.htm';
  const html = `<table class="tableFile">
    <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th></tr>
    <tr><td scope="row">1</td><td scope="row">8-K/A</td><td scope="row"><a href="/ix?doc=/Archives/edgar/data/40533/000119312526488476/d167878d8ka.htm">d167878d8ka.htm</a></td><td scope="row">8-K/A</td></tr>
    <tr><td scope="row">2</td><td scope="row">EX-99.1</td><td scope="row"><a href="/Archives/edgar/data/40533/000119312526488476/ex99.htm">ex99.htm</a></td><td scope="row">EX-99.1</td></tr>
  </table>`;
  assert.equal(filingDocUrl(html, index), 'https://www.sec.gov/Archives/edgar/data/40533/000119312526488476/d167878d8ka.htm');
  assert.equal(filingDocUrl('<p>no table</p>', index), null);
});

test('a filing index whose Seq 1 row has no link yields no document rather than the next row\'s exhibit', () => {
  const index = 'https://www.sec.gov/Archives/edgar/data/40533/000119312526488476/0001193125-26-488476-index.htm';
  const html = `<table class="tableFile">
    <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th></tr>
    <tr><td scope="row">1</td><td scope="row">8-K</td><td scope="row">&nbsp;</td><td scope="row">8-K</td></tr>
    <tr><td scope="row">2</td><td scope="row">EX-99.1</td><td scope="row"><a href="/Archives/edgar/data/40533/000119312526488476/ex99.htm">ex99.htm</a></td><td scope="row">EX-99.1</td></tr>
  </table>`;
  assert.equal(filingDocUrl(html, index), null);
});

test('fetchArticleText asks a host that answered 429 nothing more in the same pass', (t) => withSchema('images_host_retry', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1)`);
  await db.query(`
    insert into items (id, source_id, url, title, body, triage, ingested_at) values
      ('a1', 's-rss', 'https://blocked.example/1', 'A1', $1, 'in', now()),
      ('a2', 's-rss', 'https://blocked.example/2', 'A2', $1, 'in', now() - interval '1 minute'),
      ('b1', 's-rss', 'https://open.example/1', 'B1', $1, 'in', now() - interval '2 minutes')`,
    ['h'.repeat(120)]);
  const seen: string[] = [];
  const body = `<article><p>${'x'.repeat(400)}</p></article>`;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    seen.push(url);
    return url.includes('blocked') ? new Response('slow down', { status: 429 }) : new Response(body, { status: 200 });
  });
  const r = await fetchArticleText(db, { concurrency: 1 });
  assert.deepEqual(seen, ['https://blocked.example/1', 'https://open.example/1']);
  assert.deepEqual(r, { checked: 3, found: 0, none: 1, retry: 2 });
  const { rows } = await db.query(`select id, image_checked_at is not null as checked from items order by id`);
  assert.deepEqual(rows, [{ id: 'a1', checked: false }, { id: 'a2', checked: false }, { id: 'b1', checked: true }]);
}));

test('a 5xx from one article leaves only that article unchecked; the rest of its host is still fetched', () => withSchema('images_host_5xx', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('s-rss', 'rss', 'https://example.com/feed', 1)`);
  await db.query(`
    insert into items (id, source_id, url, title, body, triage, ingested_at) values
      ('broken', 's-rss', 'https://same.example/broken', 'Broken', $1, 'in', now()),
      ('good', 's-rss', 'https://same.example/good', 'Good', $1, 'in', now() - interval '1 minute')`,
    ['h'.repeat(120)]);
  const seen: string[] = [];
  const r = await fetchArticleText(db, {
    concurrency: 1,
    lookUp: async (url) => {
      seen.push(url);
      return url.endsWith('broken') ? { outcome: 'retry', image: null, text: null } : { outcome: 'none', image: null, text: 'y'.repeat(400) };
    },
  });
  assert.deepEqual(seen, ['https://same.example/broken', 'https://same.example/good']);
  assert.deepEqual(r, { checked: 2, found: 0, none: 1, retry: 1 });
  const { rows } = await db.query(`select id, image_checked_at is not null as checked, article_text from items order by id`);
  assert.deepEqual(rows, [{ id: 'broken', checked: false, article_text: null }, { id: 'good', checked: true, article_text: 'y'.repeat(400) }]);
}));
