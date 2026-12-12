import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  minAuthors,
  topicSlug,
  verifyProposals,
  type InputPost,
  type Proposal,
  type VerifyContext,
} from '../src/topics/verify.ts';

function post(n: number, author_id: string, text: string): InputPost {
  return { n, item_id: `x:${n}`, author_id, text };
}

function makeCtx(overrides: Partial<VerifyContext> = {}): VerifyContext {
  return {
    posts: [],
    aliases: [],
    entityAliases: [],
    existingIds: new Set(),
    blocked: { ids: new Set(), phrases: new Set() },
    priceable: new Set(['coin:bitcoin', 'coin:ethereum', 'rates', 'oil']),
    minAuthors: 2,
    floodShare: 0.15,
    ...overrides,
  };
}

test('a subject 2 followed people post about is kept, with only priceable targets', () => {
  const posts = [
    post(1, 'p:alice', 'The yen carry trade unwinding is hitting risk assets'),
    post(2, 'p:bob', 'Watch the BOJ as yen carry trade unwinding accelerates'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `unrelated post ${i}`)),
  ];
  const proposal: Proposal = {
    name: 'Yen carry trade',
    phrases: ['yen carry trade', 'carry trade unwinding'],
    posts: [1, 2],
    targets: ['coin:bitcoin', 'coin:made-up', 'rates'],
  };

  const result = verifyProposals(
    [proposal],
    makeCtx({ posts, priceable: new Set(['coin:bitcoin', 'rates']), minAuthors: 2 }),
  );

  assert.equal(result.refused.length, 0);
  assert.equal(result.kept.length, 1);
  assert.deepEqual(result.kept[0], {
    id: 't:yen-carry-trade',
    name: 'Yen carry trade',
    phrases: ['yen carry trade', 'carry trade unwinding'],
    targets: ['coin:bitcoin', 'rates'],
    authors: ['p:alice', 'p:bob'],
    items: ['x:1', 'x:2'],
  });
});

test('targets keep at most the first 3 unique priceable entries', () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade unwinding now'),
    post(2, 'p:bob', 'yen carry trade unwinding again'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `noise ${i}`)),
  ];
  const proposal: Proposal = {
    name: 'Yen carry trade',
    phrases: ['yen carry trade', 'carry trade unwinding'],
    posts: [1, 2],
    targets: ['coin:made-up', 'coin:bitcoin', 'coin:bitcoin', 'rates', 'oil', 'coin:ethereum'],
  };

  const result = verifyProposals([proposal], makeCtx({ posts }));
  assert.equal(result.kept.length, 1);
  assert.deepEqual(result.kept[0].targets, ['coin:bitcoin', 'rates', 'oil']);
});

test("the bar counts matched authors, not the AI's post list", () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade unwinding'),
    post(2, 'p:alice', 'more yen carry trade chatter'),
    post(3, 'p:bob', 'completely unrelated lunch post'),
    post(4, 'p:carol', 'another unrelated post about coffee'),
    ...Array.from({ length: 16 }, (_, i) => post(i + 5, `p:other-${i}`, `filler ${i}`)),
  ];
  const proposal: Proposal = {
    name: 'Yen carry trade',
    phrases: ['yen carry trade', 'carry trade unwinding'],
    posts: [1, 3, 4],
    targets: ['rates'],
  };

  const result = verifyProposals([proposal], makeCtx({ posts, minAuthors: 2 }));
  assert.equal(result.kept.length, 0);
  assert.equal(result.refused.length, 1);
  assert.equal(result.refused[0].name, 'Yen carry trade');
  assert.match(result.refused[0].reason, /authors/i);
});

test('a phrase already an alias, in any case, is dropped', () => {
  const posts = [
    post(1, 'p:alice', 'The carry trade and boj hike and yen unwind matter'),
    post(2, 'p:bob', 'Expect a boj hike and yen unwind soon'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];
  const proposal: Proposal = {
    name: 'Yen unwind',
    phrases: ['carry trade', 'boj hike', 'yen unwind'],
    posts: [1, 2],
    targets: ['rates'],
  };

  const result = verifyProposals(
    [proposal],
    makeCtx({
      posts,
      aliases: [{ entity_id: 't:rates', alias: 'Carry Trade', mode: 'word_ci' }],
    }),
  );

  assert.equal(result.refused.length, 0);
  assert.equal(result.kept.length, 1);
  assert.deepEqual(result.kept[0].phrases, ['boj hike', 'yen unwind']);
});

test('a phrase matching more than 15% of posts is dropped', () => {
  const posts = [
    post(1, 'p:alice', 'tariff shock and trade war escalation'),
    post(2, 'p:bob', 'tariff shock and trade war escalation'),
    post(3, 'p:carol', 'tariff shock and trade war escalation'),
    post(4, 'p:dave', 'tariff shock hits margins'),
    ...Array.from({ length: 16 }, (_, i) => post(i + 5, `p:other-${i}`, `quiet day ${i}`)),
  ];
  // 20 posts total: 'tariff shock' matches 4/20 = 20% (> 0.15, dropped),
  // 'trade war' and 'war escalation' each match 3/20 = 15% (<= 0.15, kept).
  const proposal: Proposal = {
    name: 'Trade war',
    phrases: ['tariff shock', 'trade war', 'war escalation'],
    posts: [1, 2, 3, 4],
    targets: ['rates'],
  };

  const result = verifyProposals([proposal], makeCtx({ posts, floodShare: 0.15 }));
  assert.equal(result.refused.length, 0);
  assert.equal(result.kept.length, 1);
  assert.deepEqual(result.kept[0].phrases, ['trade war', 'war escalation']);
});

test('a phrase matching zero input posts is dropped while the subject stays kept', () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade unwinding is accelerating'),
    post(2, 'p:bob', 'yen carry trade unwinding hits funding'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];
  const proposal: Proposal = {
    name: 'Yen carry trade',
    phrases: ['yen carry trade', 'carry trade unwinding', 'invented phantom phrase'],
    posts: [1, 2],
    targets: ['rates'],
  };

  const result = verifyProposals([proposal], makeCtx({ posts }));
  assert.equal(result.refused.length, 0);
  assert.equal(result.kept.length, 1);
  assert.deepEqual(result.kept[0].phrases, ['yen carry trade', 'carry trade unwinding']);
});

test('fewer than 2 surviving phrases refuses the subject', () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade and bitcoin'),
    post(2, 'p:bob', 'yen carry trade and bitcoin'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];
  const proposal: Proposal = {
    name: 'Yen carry trade',
    phrases: ['yen carry trade', 'bitcoin'],
    posts: [1, 2],
    targets: ['coin:bitcoin'],
  };

  const result = verifyProposals(
    [proposal],
    makeCtx({
      posts,
      aliases: [{ entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' }],
    }),
  );

  assert.equal(result.kept.length, 0);
  assert.equal(result.refused.length, 1);
  assert.equal(result.refused[0].name, 'Yen carry trade');
  assert.ok(result.refused[0].reason.length > 0);
});

test('a retracted id or phrase is never re-created', () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade and boj pivot and funding squeeze'),
    post(2, 'p:bob', 'yen carry trade and boj pivot and funding squeeze'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];

  const byId = verifyProposals(
    [
      {
        name: 'Yen carry trade',
        phrases: ['yen carry trade', 'boj pivot'],
        posts: [1, 2],
        targets: ['rates'],
      },
    ],
    makeCtx({
      posts,
      blocked: { ids: new Set(['t:yen-carry-trade']), phrases: new Set() },
    }),
  );
  assert.equal(byId.kept.length, 0);
  assert.equal(byId.refused.length, 1);

  const byPhrase = verifyProposals(
    [
      {
        name: 'BOJ funding',
        phrases: ['Yen Carry Trade', 'boj pivot'],
        posts: [1, 2],
        targets: ['rates'],
      },
      {
        name: 'BOJ funding shift',
        phrases: ['yen carry trade', 'boj pivot', 'funding squeeze'],
        posts: [1, 2],
        targets: ['rates'],
      },
    ],
    makeCtx({
      posts,
      blocked: { ids: new Set(), phrases: new Set(['yen carry trade']) },
    }),
  );
  // First proposal loses 'Yen Carry Trade', leaving only 1 phrase -> refused.
  // Second proposal loses 'yen carry trade', keeps the other 2 -> kept without the blocked phrase.
  assert.equal(byPhrase.refused.length, 1);
  assert.equal(byPhrase.refused[0].name, 'BOJ funding');
  assert.equal(byPhrase.kept.length, 1);
  assert.deepEqual(byPhrase.kept[0].phrases, ['boj pivot', 'funding squeeze']);
});

test('an existing topic id is refused', () => {
  const posts = [
    post(1, 'p:alice', 'interest rate cut and fed funds'),
    post(2, 'p:bob', 'interest rate cut and fed funds'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];

  const result = verifyProposals(
    [{ name: 'Rates', phrases: ['interest rate cut', 'fed funds'], posts: [1, 2], targets: ['rates'] }],
    makeCtx({ posts, existingIds: new Set(['t:rates']) }),
  );
  assert.equal(result.kept.length, 0);
  assert.equal(result.refused.length, 1);
});

test('two proposals with the same slug or phrase: the first wins', () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade and boj hike and funding squeeze'),
    post(2, 'p:bob', 'yen carry trade and boj hike and funding squeeze'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];

  const sameSlug = verifyProposals(
    [
      { name: 'Yen carry trade', phrases: ['yen carry trade', 'boj hike'], posts: [1, 2], targets: ['rates'] },
      { name: 'Yen Carry Trade!', phrases: ['funding squeeze', 'boj hike'], posts: [1, 2], targets: ['rates'] },
    ],
    makeCtx({ posts }),
  );
  assert.equal(sameSlug.kept.length, 1);
  assert.equal(sameSlug.kept[0].name, 'Yen carry trade');
  assert.equal(sameSlug.refused.length, 1);
  assert.equal(sameSlug.refused[0].name, 'Yen Carry Trade!');

  const sharedPhrase = verifyProposals(
    [
      { name: 'Yen carry trade', phrases: ['yen carry trade', 'boj hike'], posts: [1, 2], targets: ['rates'] },
      { name: 'BOJ funding', phrases: ['BOJ hike', 'funding squeeze'], posts: [1, 2], targets: ['rates'] },
    ],
    makeCtx({ posts }),
  );
  assert.equal(sharedPhrase.kept.length, 1);
  assert.equal(sharedPhrase.kept[0].name, 'Yen carry trade');
  assert.equal(sharedPhrase.refused.length, 1);
  assert.equal(sharedPhrase.refused[0].name, 'BOJ funding');
});

test('a refused proposal does not block a later proposal from using its slug or phrases', () => {
  const posts = [
    post(1, 'p:alice', 'only one author mentions rare phrase and lone signal'),
    post(2, 'p:alice', 'yen carry trade and boj hike'),
    post(3, 'p:bob', 'yen carry trade and boj hike'),
    ...Array.from({ length: 17 }, (_, i) => post(i + 4, `p:other-${i}`, `filler ${i}`)),
  ];

  const result = verifyProposals(
    [
      { name: 'Yen carry trade', phrases: ['rare phrase', 'lone signal'], posts: [1], targets: [] },
      { name: 'Yen carry trade', phrases: ['yen carry trade', 'boj hike'], posts: [2, 3], targets: ['rates'] },
    ],
    makeCtx({ posts }),
  );
  assert.equal(result.refused.length, 1);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].id, 't:yen-carry-trade');
});

test('phrase matching is word-bounded and does not match substrings of common words', () => {
  const posts = [
    post(1, 'p:alice', 'carry and rate moved together'),
    post(2, 'p:bob', 'carrying groceries and moderate output'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];

  const result = verifyProposals(
    [{ name: 'Substring trap', phrases: ['carry', 'rate'], posts: [1, 2], targets: [] }],
    makeCtx({ posts }),
  );
  assert.equal(result.kept.length, 0);
  assert.equal(result.refused.length, 1);
  assert.match(result.refused[0].reason, /authors/i);
});

test('duplicate phrases within one proposal only count once', () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade unwinding'),
    post(2, 'p:bob', 'yen carry trade unwinding'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];

  const result = verifyProposals(
    [{ name: 'Yen carry trade', phrases: ['yen carry trade', 'Yen Carry Trade'], posts: [1, 2], targets: [] }],
    makeCtx({ posts }),
  );
  assert.equal(result.kept.length, 0);
  assert.equal(result.refused.length, 1);
});

test('empty or punctuation-only name is refused', () => {
  const posts = [
    post(1, 'p:alice', 'yen carry trade unwinding'),
    post(2, 'p:bob', 'yen carry trade unwinding'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];

  const result = verifyProposals(
    [{ name: '!!!', phrases: ['yen carry trade', 'carry trade unwinding'], posts: [1, 2], targets: [] }],
    makeCtx({ posts }),
  );
  assert.equal(result.kept.length, 0);
  assert.equal(result.refused.length, 1);
  assert.ok(result.refused[0].reason.length > 0);
});

test('minAuthors scales with the follow list', () => {
  assert.equal(minAuthors(138, {}), 2);
  assert.equal(minAuthors(180, {}), 3);
  assert.equal(minAuthors(300, {}), 5);
  assert.equal(minAuthors(10, {}), 2);
  assert.equal(minAuthors(138, { FIBER_TOPIC_MIN_AUTHORS: '4' }), 4);
  assert.equal(minAuthors(138, { FIBER_TOPIC_MIN_AUTHORS: '   ' }), 2);
  assert.throws(() => minAuthors(138, { FIBER_TOPIC_MIN_AUTHORS: '0' }), /FIBER_TOPIC_MIN_AUTHORS/);
  assert.throws(() => minAuthors(138, { FIBER_TOPIC_MIN_AUTHORS: 'abc' }), /FIBER_TOPIC_MIN_AUTHORS/);
});

test('topicSlug normalizes, trims, and caps length at 40 characters', () => {
  assert.equal(topicSlug('Yen carry trade!'), 'yen-carry-trade');
  assert.equal(topicSlug('Post-quantum'), 'post-quantum');
  assert.equal(topicSlug('  ---AI & Chip Export Controls!!!  '), 'ai-chip-export-controls');
  const long = topicSlug('very long topic name that definitely exceeds forty characters total');
  assert.ok(long.length <= 40);
  assert.ok(!long.endsWith('-'));
  assert.equal(topicSlug(`${'a'.repeat(39)} b`), 'a'.repeat(39));
  assert.equal(topicSlug('!!!'), '');
});

test('a proposal whose phrases all contain a coin alias is refused (I2)', () => {
  const posts = [
    post(1, 'p:alice', 'Bitcoin crashed hard as Bitcoin selloff hit thin liquidity'),
    post(2, 'p:bob', 'Another Bitcoin crashed headline during the Bitcoin selloff'),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];
  const coinAlias = { entity_id: 'cg:bitcoin', alias: 'Bitcoin', mode: 'word_ci' as const };
  const result = verifyProposals(
    [
      {
        name: 'Bitcoin crash',
        phrases: ['Bitcoin crashed', 'Bitcoin selloff'],
        posts: [1, 2],
        targets: ['coin:bitcoin'],
      },
    ],
    makeCtx({
      posts,
      aliases: [coinAlias],
      entityAliases: [coinAlias],
    }),
  );

  assert.equal(result.kept.length, 0);
  assert.equal(result.refused.length, 1);
  assert.equal(result.refused[0].name, 'Bitcoin crash');
  assert.match(result.refused[0].reason, /fewer than 2/i);
});

test('a proposal with 2 clean phrases plus one containing a person or org alias keeps the 2 (I2)', () => {
  const posts = [
    post(
      1,
      'p:alice',
      'Vitalik scaling plan sparks debate on blob fee market and rollup sequencing and Cloudflare situation',
    ),
    post(
      2,
      'p:bob',
      'Watching blob fee market and rollup sequencing after the Vitalik scaling plan and Cloudflare situation',
    ),
    ...Array.from({ length: 18 }, (_, i) => post(i + 3, `p:other-${i}`, `filler ${i}`)),
  ];
  const entityAliases = [
    { entity_id: 'p:vitalik-buterin', alias: 'Vitalik', mode: 'word_ci' as const },
    { entity_id: 'o:cloudflare', alias: 'Cloudflare', mode: 'word_ci' as const },
  ];
  const result = verifyProposals(
    [
      {
        name: 'Rollup fee market',
        phrases: ['Vitalik scaling plan', 'Cloudflare situation', 'blob fee market', 'rollup sequencing'],
        posts: [1, 2],
        targets: ['coin:ethereum'],
      },
    ],
    makeCtx({
      posts,
      aliases: [...entityAliases, { entity_id: 't:rates', alias: 'blob', mode: 'word_ci' }],
      entityAliases,
    }),
  );

  assert.equal(result.refused.length, 0);
  assert.equal(result.kept.length, 1);
  assert.deepEqual(result.kept[0].phrases, ['blob fee market', 'rollup sequencing']);
});

test('a topic whose surviving phrases together match more than 2x floodShare is refused', () => {
  const posts = [
    post(1, 'p:alice', 'alpha wave signal'),
    post(2, 'p:bob', 'alpha wave signal'),
    post(3, 'p:carol', 'alpha wave signal'),
    post(4, 'p:dave', 'beta wave signal'),
    post(5, 'p:erin', 'beta wave signal'),
    post(6, 'p:frank', 'beta wave signal'),
    post(7, 'p:grace', 'gamma wave signal'),
    ...Array.from({ length: 13 }, (_, i) => post(i + 8, `p:other-${i}`, `quiet day ${i}`)),
  ];
  // 20 posts total, floodShare 0.15: each phrase is <= 15%, combined 7/20 = 35% > 30% -> refused.
  const tooBroad = verifyProposals(
    [
      {
        name: 'Broad wave',
        phrases: ['alpha wave', 'beta wave', 'gamma wave'],
        posts: [1, 2, 3, 4, 5, 6, 7],
        targets: ['rates'],
      },
    ],
    makeCtx({ posts, floodShare: 0.15 }),
  );
  assert.equal(tooBroad.kept.length, 0);
  assert.equal(tooBroad.refused.length, 1);
  assert.equal(tooBroad.refused[0].name, 'Broad wave');
  assert.match(tooBroad.refused[0].reason, /30%|combined|flood/i);

  // At the exact 2x floodShare boundary (6/20 = 30% <= 30%), the topic is kept.
  const atBoundary = verifyProposals(
    [
      {
        name: 'Boundary wave',
        phrases: ['alpha wave', 'beta wave'],
        posts: [1, 2, 3, 4, 5, 6],
        targets: ['rates'],
      },
    ],
    makeCtx({ posts, floodShare: 0.15 }),
  );
  assert.equal(atBoundary.refused.length, 0);
  assert.equal(atBoundary.kept.length, 1);
});
