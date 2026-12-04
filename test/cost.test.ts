import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { routeBatch } from '../src/batch.ts';
import { jaccard, sameStory, titleTokens } from '../src/dedup.ts';
import { extractOnce, judge, leversFromEnv } from '../src/extract.ts';
import type { ClaudeRequest, ClaudeResult } from '../src/llm.ts';
import { closedWindows, windowSpan } from '../src/poll.ts';
import type { Extracted } from '../src/prompt.ts';

test('titles are compared as token sets without stopwords, case or possessives', () => {
  assert.deepEqual([...titleTokens("Elon Musk says Bitcoin's 'safe for now'")], ['elon', 'musk', 'bitcoin', 'safe', 'now']);
  assert.equal(jaccard(titleTokens('SEC approves spot Solana ETF'), titleTokens('SEC Approves Spot Solana ETFs')), 4 / 6);
});

test('a near-identical title from another source sharing an entity is the same story', () => {
  const earlier = [
    { id: 'wire', source_id: 'businesswire', title: 'Acme Corp Announces $50 Million Bitcoin Purchase', entities: ['cg:bitcoin', 'o:acme'] },
    { id: 'other', source_id: 'coindesk', title: 'Bitcoin ETF outflows hit record', entities: ['cg:bitcoin'] },
  ];
  const item = (source_id: string, title: string, entities: string[]) => ({ source_id, title, entities });
  assert.equal(sameStory(item('prnewswire', 'Acme Corp announces $50 million Bitcoin purchase', ['o:acme']), earlier), 'wire');
  assert.equal(sameStory(item('businesswire', 'Acme Corp announces $50 million Bitcoin purchase', ['o:acme']), earlier), null, 'same source');
  assert.equal(sameStory(item('prnewswire', 'Acme Corp announces $50 million Bitcoin purchase', ['o:other']), earlier), null, 'no shared entity');
  assert.equal(sameStory(item('theblock', 'Bitcoin ETF inflows return after record outflows', ['cg:bitcoin']), earlier), null, 'related, not the same');
});

test('levers follow their env vars and fall back to the defaults', () => {
  assert.deepEqual(leversFromEnv({ FIBER_DEDUP: '0', FIBER_GATE: '1', FIBER_EXTRACT_THINKING: '0' }), { dedup: false, gate: true, thinking: false, batch: false });
  assert.deepEqual(leversFromEnv({ FIBER_GATE: '0' }).gate, false);
});

const signal = (s: Pick<Extracted, 'quote' | 'statement' | 'entities'> & Partial<Extracted>): Extracted => ({
  speaker: null, kind: 'fact', polarity: 'neutral', specific: true, novel: true, major: false, ...s,
});

test('gate sources are screened by Haiku, always sources and gate passes are extracted, a no is stored and skipped', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources (id, kind, url, tier, extract) values
      ('cd', 'rss', 'https://example.com/cd', 1, 'always'), ('boe', 'rss', 'https://example.com/boe', 1, 'gate'),
      ('pr', 'rss', 'https://example.com/pr', 2, 'always')`);
    await db.query(`insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('o:boe', 'org', 'Bank of England')`);
    await db.query(
      `insert into items (id, source_id, url, title, body, triage, ingested_at) values
       ('a', 'cd', 'https://example.com/a', 'Strategy buys 1,000 more Bitcoin', 'Strategy bought 1,000 BTC.', 'in', '2026-12-01T00:00:00Z'),
       ('b', 'boe', 'https://example.com/b', 'Bank Rate increased to 4%', 'The MPC voted to raise Bank Rate to 4%.', 'in', '2026-12-01T00:01:00Z'),
       ('c', 'boe', 'https://example.com/c', 'Minutes of the Court of Directors', 'The Court met.', 'in', '2026-12-01T00:02:00Z'),
       ('d', 'pr', 'https://example.com/d', 'Strategy buys 1,000 more Bitcoin', 'Strategy bought 1,000 BTC, it said.', 'in', '2026-12-01T00:03:00Z')`,
    );
    await db.query(`insert into item_mentions values ('a', 'cg:bitcoin', 'Bitcoin'), ('b', 'o:boe', 'source:boe'), ('c', 'o:boe', 'source:boe'), ('d', 'cg:bitcoin', 'Bitcoin')`);

    const requests: ClaudeRequest[] = [];
    const meta = { model: 'fake', duration_ms: 100, usage: { input_tokens: 10, output_tokens: 5 }, cost_usd: 0.01, error: null };
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
      requests.push(req);
      if (req.model === 'haiku') return { output: { extract: req.user.includes('Bank Rate'), reason: 'fake' }, meta };
      if (req.user.includes('Title: Bank Rate')) {
        return { output: { signals: [signal({ quote: 'raise Bank Rate to 4%', statement: 'The MPC raised Bank Rate to 4%.', entities: [{ id: 'o:boe', role: 'subject' }] })] }, meta };
      }
      return { output: { signals: [signal({ quote: 'Strategy bought 1,000 BTC', statement: 'Strategy bought 1,000 BTC.', entities: [{ id: 'cg:bitcoin', role: 'subject' }] })] }, meta };
    };

    const sum = await extractOnce(db, { run, version: 'v2', levers: { dedup: true, gate: true, thinking: true, batch: false } });
    assert.deepEqual(
      requests.map((r) => [r.model ?? 'sonnet', /Title: (.*)/.exec(r.user)![1]]),
      [['sonnet', 'Strategy buys 1,000 more Bitcoin'], ['haiku', 'Bank Rate increased to 4%'], ['sonnet', 'Bank Rate increased to 4%'], ['haiku', 'Minutes of the Court of Directors']],
    );
    assert.deepEqual({ calls: sum.calls, repeats: sum.repeats, gate: sum.gate }, { calls: 2, repeats: 1, gate: { yes: 1, no: 1, errors: 0, cost_usd: 0.02 } });
    assert.deepEqual(
      (await db.query(`select item_id, step, prompt_version, output->>'extract' as extract from llm_calls order by id`)).rows,
      [
        { item_id: 'a', step: 'extract', prompt_version: 'v2', extract: null },
        { item_id: 'b', step: 'gate', prompt_version: 'gate-v1', extract: 'true' },
        { item_id: 'b', step: 'extract', prompt_version: 'v2', extract: null },
        { item_id: 'c', step: 'gate', prompt_version: 'gate-v1', extract: 'false' },
      ],
    );
    assert.deepEqual((await db.query(`select id, story_of from items where story_of is not null`)).rows, [{ id: 'd', story_of: 'a' }]);

    requests.length = 0;
    assert.equal((await extractOnce(db, { run, version: 'v2', levers: { dedup: true, gate: true, thinking: true, batch: false } })).calls, 0);
    assert.equal(requests.length, 0);

    // With the gate off, the item it turned away is extracted after all.
    assert.equal((await extractOnce(db, { run, version: 'v2', levers: { dedup: true, gate: false, thinking: true, batch: false } })).calls, 1);
    assert.deepEqual(requests.map((r) => [r.model ?? 'sonnet', /Title: (.*)/.exec(r.user)![1]]), [['sonnet', 'Minutes of the Court of Directors']]);
  } finally {
    await db.end();
  }
});

test('gate-passed items of one source are extracted in one batch call, each signal filed and grounded under its own item', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources (id, kind, url, tier, extract) values ('boe', 'rss', 'https://example.com/boe', 1, 'gate')`);
    await db.query(`insert into entities (id, type, name) values ('o:boe', 'org', 'Bank of England'), ('p:bailey', 'person', 'Andrew Bailey')`);
    await db.query(
      `insert into items (id, source_id, url, title, body, triage, ingested_at) values
       ('b1', 'boe', 'https://example.com/b1', 'Bank Rate held', 'The MPC held Bank Rate at 4%.', 'in', '2026-12-01T00:00:00Z'),
       ('b2', 'boe', 'https://example.com/b2', 'Bailey speech', 'Andrew Bailey said inflation is falling.', 'in', '2026-12-01T00:01:00Z')`,
    );
    await db.query(`insert into item_mentions values ('b1', 'o:boe', 'source:boe'), ('b2', 'o:boe', 'source:boe'), ('b2', 'p:bailey', 'Bailey')`);
    const meta = { model: 'fake', duration_ms: 100, usage: { input_tokens: 10, output_tokens: 6 }, cost_usd: 0.02, error: null };
    const requests: ClaudeRequest[] = [];
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
      requests.push(req);
      if (req.model === 'haiku') return { output: { extract: true, reason: 'fake' }, meta };
      return { output: { items: [
        { index: 0, signals: [
          signal({ quote: 'held Bank Rate at 4%', statement: 'The MPC held Bank Rate at 4%.', entities: [{ id: 'o:boe', role: 'subject' }, { id: 'p:bailey', role: 'mentioned' }], speaker: 'p:bailey' }),
          signal({ quote: 'inflation is falling', statement: 'Inflation is falling.', entities: [{ id: 'o:boe', role: 'subject' }] }),
        ] },
        { index: 1, signals: [signal({ quote: 'inflation is falling', statement: 'Andrew Bailey said inflation is falling.', entities: [{ id: 'p:bailey', role: 'subject' }], speaker: 'p:bailey' })] },
      ] }, meta };
    };
    const sum = await extractOnce(db, { run, version: 'v2', levers: { dedup: true, gate: true, thinking: true, batch: true } });
    assert.deepEqual(requests.map((r) => r.model ?? 'sonnet'), ['haiku', 'haiku', 'sonnet']);
    assert.match(requests[2].user, /^Item 0\nSource: boe\nTitle: Bank Rate held\n/);
    assert.deepEqual({ calls: sum.calls, statuses: sum.statuses }, { calls: 1, statuses: { ok: 2, unverified: 1, duplicate: 0 } });
    assert.deepEqual(
      (await db.query(`select s.item_id, s.status, s.speaker_entity_id, array_agg(se.entity_id) as entities from signals s
                       join signal_entities se on se.signal_id = s.id group by s.id order by s.id`)).rows,
      [
        { item_id: 'b1', status: 'ok', speaker_entity_id: null, entities: ['o:boe'] },
        { item_id: 'b1', status: 'unverified', speaker_entity_id: null, entities: ['o:boe'] },
        { item_id: 'b2', status: 'ok', speaker_entity_id: 'p:bailey', entities: ['p:bailey'] },
      ],
    );
    assert.deepEqual(
      (await db.query(`select item_id, prompt_version, usage from llm_calls where step = 'extract' order by item_id`)).rows,
      [
        { item_id: 'b1', prompt_version: 'v3', usage: { input_tokens: 5, output_tokens: 3, cost_usd: 0.01, batch: 2 } },
        { item_id: 'b2', prompt_version: 'v3', usage: { input_tokens: 5, output_tokens: 3, cost_usd: 0.01, batch: 2 } },
      ],
    );
    assert.equal((await extractOnce(db, { run, version: 'v2', levers: { dedup: true, gate: true, thinking: true, batch: true } })).calls, 0);
  } finally {
    await db.end();
  }
});

test('a failed gate call lets the item through', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources (id, kind, url, tier, extract) values ('boe', 'rss', 'https://example.com/boe', 1, 'gate')`);
    await db.query(`insert into entities (id, type, name) values ('o:boe', 'org', 'Bank of England')`);
    await db.query(`insert into items (id, source_id, url, title, body, triage) values ('b', 'boe', 'https://example.com/b', 'Bank Rate held', 'Held.', 'in')`);
    await db.query(`insert into item_mentions values ('b', 'o:boe', 'source:boe')`);
    const meta = { model: 'fake', duration_ms: null, usage: null, cost_usd: null, error: null };
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> =>
      req.model === 'haiku' ? { output: null, meta: { ...meta, error: 'claude error: overloaded' } } : { output: { signals: [] }, meta };
    const sum = await extractOnce(db, { run, version: 'v2', levers: { dedup: true, gate: true, thinking: true, batch: false } });
    assert.deepEqual({ calls: sum.calls, gate: sum.gate }, { calls: 1, gate: { yes: 1, no: 0, errors: 1, cost_usd: 0 } });
  } finally {
    await db.end();
  }
});

test('a batch signal keeps only its own item candidates and is grounded against its own item', () => {
  const items = [
    { candidates: [{ id: 'cg:bitcoin', name: 'Bitcoin', type: 'asset' as const }] },
    { candidates: [{ id: 'o:boe', name: 'Bank of England', type: 'org' as const }, { id: 'p:bailey', name: 'Andrew Bailey', type: 'person' as const }] },
  ];
  const routed = routeBatch({ items: [
    { index: 0, signals: [
      signal({ quote: 'Bitcoin rose 5%', statement: 'Bitcoin rose 5%.', entities: [{ id: 'cg:bitcoin', role: 'subject' }, { id: 'o:boe', role: 'mentioned' }], speaker: 'p:bailey' }),
      signal({ quote: 'Bank Rate held', statement: 'The BoE held Bank Rate.', entities: [{ id: 'o:boe', role: 'subject' }] }),
    ] },
    { index: 1, signals: [signal({ quote: 'Bank Rate held at 4%', statement: 'The BoE held Bank Rate at 4%.', entities: [{ id: 'o:boe', role: 'subject' }], speaker: 'p:bailey' })] },
    { index: 7, signals: [signal({ quote: 'x', statement: 'x', entities: [{ id: 'cg:bitcoin', role: 'subject' }] })] },
  ] }, items);
  assert.deepEqual(routed.map((r) => r.map((s) => [s.statement, s.entities.map((e) => e.id), s.speaker])), [
    [['Bitcoin rose 5%.', ['cg:bitcoin'], null]],
    [['The BoE held Bank Rate at 4%.', ['o:boe'], 'p:bailey']],
  ]);
  const texts = [{ title: 'Bitcoin jumps', body: 'Bitcoin rose 5% on Monday.' }, { title: 'BoE decision', body: 'Bank Rate held at 4% by the MPC.' }];
  const borrowed = signal({ quote: 'Bank Rate held at 4%', statement: 'Bitcoin rose as Bank Rate held.', entities: [{ id: 'cg:bitcoin', role: 'subject' }] });
  const [own, moved] = routeBatch({ items: [{ index: 0, signals: [routed[0][0], borrowed] }] }, items)[0];
  assert.equal(judge(own, texts[0], []).status, 'ok');
  assert.equal(judge(moved, texts[0], []).status, 'unverified', 'quote is in item 1, not item 0');
});

test('the window span is configurable and a wider span cuts fewer, longer windows', () => {
  const seg = (id: string, t0: number) => ({ id, t0, t1: t0 + 20, text: id, speaker: null });
  const pending = [seg('a', 0), seg('b', 60), seg('c', 100), seg('d', 170), seg('e', 200)];
  assert.deepEqual(closedWindows(pending, 400, false, 90).map((w) => w.segments.map((s) => s.id)), [['a', 'b'], ['c', 'd'], ['e']]);
  assert.deepEqual(closedWindows(pending, 400, false, 180).map((w) => w.segments.map((s) => s.id)), [['a', 'b', 'c', 'd'], ['e']]);
  assert.equal(windowSpan({}), 90);
  assert.equal(windowSpan({ FIBER_WINDOW_S: '180' }), 180);
  assert.throws(() => windowSpan({ FIBER_WINDOW_S: 'abc' }), /FIBER_WINDOW_S/);
});
