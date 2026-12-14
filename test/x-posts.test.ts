import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { normHandle, parsePosts, postItem, type XPost } from '../src/x/posts.ts';

type RawFixtureItem = Record<string, any>;

const fixture: RawFixtureItem[] = JSON.parse(
  readFileSync(new URL('fixtures/x/apify-posts.json', import.meta.url), 'utf8'),
);

test('parsePosts reads the fixture', () => {
  const { posts, skipped } = parsePosts(fixture);
  assert.equal(posts.length + skipped.length, fixture.length);
  assert.equal(posts.length, 32);
  assert.deepEqual(skipped, []);

  const byKind = (kind: XPost['kind']) => posts.filter((p) => p.kind === kind);
  assert.equal(byKind('post').length, 3);
  assert.equal(byKind('quote').length, 2);
  assert.equal(byKind('reply').length, 12);
  assert.equal(byKind('retweet').length, 15);

  const retweet = posts.find((p) => p.id === '2131537584627335365');
  assert.equal(retweet?.kind, 'retweet');
  assert.equal(retweet?.quoted_url, null);

  const reply = posts.find((p) => p.id === '2131517061411356812');
  assert.equal(reply?.kind, 'reply');
  assert.equal(reply?.quoted_url, null);

  const quote = posts.find((p) => p.id === '2131502816380502387');
  assert.equal(quote?.kind, 'quote');
  assert.equal(quote?.handle, 'NickTimiraos');
  assert.equal(quote?.url, 'https://x.com/nicktimiraos/status/2131502816380502387');
  assert.equal(quote?.quoted_url, 'https://x.com/FedResearch/status/2131471990049685912');
  assert.deepEqual(quote?.created_at, new Date('Fri Dec 11 21:34:07 +0000 2026'));
});

test('a quote post preserves quoted text and author in body and meta', () => {
  const { posts } = parsePosts(fixture);
  const rawById = new Map(fixture.map((r) => [r.id, r]));
  const quotes = posts.filter((p) => p.kind === 'quote');
  assert.equal(quotes.length, 2);

  for (const q of quotes) {
    assert.ok(q.quoted_url, `quote ${q.id} should have quoted_url`);
    assert.ok(q.quoted?.text, `quote ${q.id} should keep quoted.text`);
    assert.ok(q.meta?.engagement, `quote ${q.id} should keep engagement metadata`);
    const item = postItem(q, q.handle);
    const quotedText: string = rawById.get(q.id)?.quoted_tweet?.text ?? '';
    assert.ok(quotedText.length >= 20, 'fixture quoted_tweet.text should be at least 20 chars');
    assert.ok(item.body.includes('[Quoting '), 'quote body should include [Quoting ...] context');
    assert.ok(item.body.includes(q.quoted.text), 'quote body should include decoded quoted text');
    assert.ok(item.body.includes(q.quoted_url), 'quote body should include quoted_url');
  }
});

test('kind precedence: reply-plus-quote is reply, retweet wins over all', () => {
  const quoteFixture = fixture.find((r) => r.id === '2131502816380502387')!;
  const replyFixture = fixture.find((r) => r.id === '2131517061411356812')!;
  const plainFixture = fixture.find((r) => r.id === '2131501846669992066')!;

  const { posts, skipped } = parsePosts([
    { ...quoteFixture, isReply: true, isQuote: true },
    { ...replyFixture, isRetweet: false, retweeted_tweet: { id: '99' } },
    { ...plainFixture, isQuote: false, quoted_tweet: { url: 'https://x.com/a/status/2' } },
    { ...plainFixture, isQuote: true, quoted_tweet: null },
  ]);

  assert.deepEqual(skipped, []);
  assert.equal(posts[0].kind, 'reply');
  assert.equal(posts[0].quoted_url, null);
  assert.equal(posts[1].kind, 'retweet');
  assert.equal(posts[2].kind, 'quote');
  assert.equal(posts[2].quoted_url, 'https://x.com/a/status/2');
  assert.equal(posts[3].kind, 'quote');
  assert.equal(posts[3].quoted_url, null);
  assert.equal(postItem(posts[3], 'Peter Schiff').body, posts[3].text);
});

test('text decodes &amp;, &lt;, and &gt; only and url ignores raw url', () => {
  const plainFixture = fixture.find((r) => r.id === '2131489918757323000')!;
  const { posts, skipped } = parsePosts([
    {
      ...plainFixture,
      url: 'https://twitter.com/wrong/status/999',
      text: 'Rates &amp; CPI &lt;3%&gt; &quot;quoted&quot; &amp;lt;literal\n\nline 2',
    },
  ]);

  assert.deepEqual(skipped, []);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].handle, plainFixture.author.userName);
  assert.equal(posts[0].url, `https://x.com/${normHandle(plainFixture.author.userName)}/status/${plainFixture.id}`);
  assert.equal(posts[0].text, 'Rates & CPI <3%> &quot;quoted&quot; &lt;literal\n\nline 2');
});

test('parsePosts sends bad rows to skipped with reasons and never throws', () => {
  const valid = fixture.find((r) => r.id === '2131486852402036839')!;
  const badRows: unknown[] = [
    null,
    undefined,
    'not-an-object',
    { ...valid, id: '' },
    { ...valid, id: undefined },
    { ...valid, author: null },
    { ...valid, author: { userName: '' } },
    { ...valid, createdAt: 'not a real date' },
    { ...valid, createdAt: null },
    { ...valid, createdAt: '' },
  ];

  const { posts, skipped } = parsePosts([...badRows, valid]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].id, valid.id);
  assert.equal(skipped.length, badRows.length);
  for (const reason of skipped) {
    assert.equal(typeof reason, 'string');
    assert.ok(reason.length > 0);
  }
});

test('normHandle', () => {
  assert.equal(normHandle('@Saylor'), 'saylor');
  assert.equal(normHandle('NickTimiraos'), 'nicktimiraos');
  assert.equal(normHandle('  @ElonMusk '), 'elonmusk');
});

test('postItem url and time', () => {
  const created_at = new Date('2026-12-01T10:00:00Z');
  const post: XPost = {
    id: '1',
    url: 'https://twitter.com/ignored/status/999',
    handle: 'saylor',
    text: 'Bitcoin is hope.',
    created_at,
    kind: 'post',
    quoted_url: null,
    likes: 0,
    author: { name: 'Michael Saylor', followers: null, automated: false, created_at: null },
  };

  assert.deepEqual(postItem(post, 'Michael Saylor'), {
    url: 'https://x.com/saylor/status/1',
    title: 'Michael Saylor on X',
    body: 'Bitcoin is hope.',
    published_at: created_at,
  });

  // Mixed-case handle produces the same lowercased URL while keeping original case on XPost.
  assert.equal(postItem({ ...post, handle: 'Saylor' }, 'Michael Saylor').url, 'https://x.com/saylor/status/1');
});

test('parsePosts keeps likes and author fields', () => {
  const { posts, skipped } = parsePosts([
    {
      id: '100',
      text: 'hello',
      createdAt: 'Fri Dec 11 21:34:07 +0000 2026',
      likeCount: 42,
      author: {
        userName: 'Foo',
        name: 'Foo Bar',
        followers: 5000,
        isAutomated: false,
        createdAt: 'Tue Mar 01 10:00:00 +0000 2016',
      },
    },
    {
      id: '101',
      text: 'bare',
      createdAt: 'Fri Dec 11 21:35:07 +0000 2026',
      author: {
        userName: 'Bar',
      },
    },
    {
      id: '102',
      text: 'bot',
      createdAt: 'Fri Dec 11 21:36:07 +0000 2026',
      likeCount: 0,
      author: {
        userName: 'BotAccount',
        name: 'Bot',
        followers: 0,
        isAutomated: true,
        createdAt: 'not a date',
      },
    },
  ]);

  assert.deepEqual(skipped, []);
  assert.equal(posts.length, 3);

  assert.equal(posts[0].likes, 42);
  assert.equal(posts[0].author.name, 'Foo Bar');
  assert.equal(posts[0].author.followers, 5000);
  assert.equal(posts[0].author.automated, false);
  assert.ok(posts[0].author.created_at instanceof Date);
  assert.equal(posts[0].author.created_at.getUTCFullYear(), 2016);

  assert.equal(posts[1].likes, 0);
  assert.equal(posts[1].author.name, '');
  assert.equal(posts[1].author.followers, null);
  assert.equal(posts[1].author.automated, false);
  assert.equal(posts[1].author.created_at, null);

  assert.equal(posts[2].likes, 0);
  assert.equal(posts[2].author.followers, 0);
  assert.equal(posts[2].author.automated, true);
  assert.equal(posts[2].author.created_at, null);
});
