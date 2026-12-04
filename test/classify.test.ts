import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import {
  buildClassifySchema,
  buildTargets,
  CATEGORY_IDS,
  classifyMessage,
  classifyOnce,
  loadClassifyPrompt,
  MACRO_MARKETS,
  validateMarkets,
} from '../src/classify.ts';
import type { ClaudeRequest, ClaudeResult } from '../src/llm.ts';

test('buildTargets and buildClassifySchema enforce the closed target enum', async () => {
  const fixture: { category_id: string; name: string }[] = JSON.parse(
    await readFile(new URL('./fixtures/coingecko-categories.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual([...CATEGORY_IDS], fixture.map((c) => c.category_id));

  const targets = buildTargets(['solana', 'bitcoin', 'solana', '']);
  assert.deepEqual(targets, [
    ...MACRO_MARKETS,
    ...CATEGORY_IDS.map((id) => `cat:${id}`),
    'coin:bitcoin',
    'coin:solana',
  ]);

  const schema = buildClassifySchema(targets);
  assert.deepEqual(schema.properties.markets.items.properties.target, { type: 'string', enum: targets });
  assert.deepEqual(schema.properties.markets.items.properties.direction, {
    type: 'string',
    enum: ['up', 'down', 'neutral'],
  });
});

test('validateMarkets drops unknown targets, bad directions, and duplicate targets', () => {
  const allowed = new Set(buildTargets(['bitcoin', 'solana']));
  assert.deepEqual(validateMarkets({ markets: [] }, allowed), []);
  assert.equal(validateMarkets(null, allowed), null);
  assert.equal(validateMarkets({}, allowed), null);
  assert.deepEqual(
    validateMarkets(
      {
        markets: [
          { target: 'rates', direction: 'down' },
          { target: 'rates', direction: 'up' },
          { target: 'coin:solana', direction: 'up' },
          { target: 'coin:not-in-registry', direction: 'up' },
          { target: 'cat:solana-ecosystem', direction: 'bullish' },
          { target: 'cat:solana-ecosystem', direction: 'neutral' },
        ],
      },
      allowed,
    ),
    [
      { target: 'rates', direction: 'down' },
      { target: 'coin:solana', direction: 'up' },
      { target: 'cat:solana-ecosystem', direction: 'neutral' },
    ],
  );
});

test('classifyMessage includes source, statement, quote, and linked entities', () => {
  const msg = classifyMessage({
    source_id: 'bloomberg-live',
    source_kind: 'stream',
    statement: 'Solana DEX volume jumped 40% this week.',
    quote: 'Solana DEX volume jumped 40 percent',
    entities: [
      { id: 'cg:solana', name: 'Solana', type: 'asset', role: 'subject', coingecko_id: 'solana' },
      { id: 'p:alice', name: 'Alice', type: 'person', role: 'mentioned', coingecko_id: null },
    ],
  });
  assert.ok(msg.includes('Source: bloomberg-live (stream)'));
  assert.ok(msg.includes('Statement: Solana DEX volume jumped 40% this week.'));
  assert.ok(msg.includes('Quote: Solana DEX volume jumped 40 percent'));
  assert.ok(msg.includes('- Solana (asset, subject, cg:solana -> coin:solana)'));
  assert.ok(msg.includes('- Alice (person, mentioned, p:alice)'));
});

test('loadClassifyPrompt loads v1 and rejects unknown versions', async () => {
  const p = await loadClassifyPrompt();
  assert.equal(p.version, 'v1');
  assert.ok(p.body.includes('cat:solana-meme-coins'));
  await assert.rejects(() => loadClassifyPrompt('v999'), /no prompt v999/);
});

test('classifyOnce persists tags, is idempotent including empty outputs, and honors backfill and source filters', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://theo@localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query(
      'truncate signal_markets, labels, signal_entities, signals, llm_calls, item_mentions, items, entity_aliases, entities, sources cascade',
    );
    await db.query(`insert into sources (id, kind, url, tier) values
      ('cd', 'rss', 'https://example.com/cd', 1),
      ('boe', 'rss', 'https://example.com/boe', 1)`);
    await db.query(`insert into entities (id, type, name, meta) values
      ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana"}'),
      ('cg:bitcoin', 'asset', 'Bitcoin', '{"coingecko_id":"bitcoin"}'),
      ('o:boe', 'org', 'Bank of England', '{}')`);
    await db.query(`insert into items (id, source_id, url, title, body, published_at, triage) values
      ('i1', 'cd', 'https://example.com/1', 'Solana rally', 'SOL jumped.', now() - interval '1 hour', 'in'),
      ('i2', 'cd', 'https://example.com/2', 'Minor note', 'Routine note.', now() - interval '1 hour', 'in'),
      ('i3', 'boe', 'https://example.com/3', 'Old rate cut', 'BoE cut rates.', now() - interval '72 hours', 'in')`);
    const callId = (
      await db.query(
        `insert into llm_calls (item_id, step, prompt_version, model, input, output)
         values ('i1', 'extract', 'v4', 'fake', 'in', '{}') returning id`,
      )
    ).rows[0].id;
    const s1 = (
      await db.query(
        `insert into signals (item_id, call_id, statement, kind, polarity, specific, novel, major, quote, quote_verified, status)
         values ('i1', $1, 'Solana rallied 10%.', 'metric', 'bullish', true, true, false, 'SOL jumped.', true, 'ok') returning id`,
        [callId],
      )
    ).rows[0].id;
    const s2 = (
      await db.query(
        `insert into signals (item_id, call_id, statement, kind, polarity, specific, novel, major, quote, quote_verified, status)
         values ('i2', $1, 'Routine conference schedule posted.', 'fact', 'none', false, true, false, 'Routine note.', true, 'ok') returning id`,
        [callId],
      )
    ).rows[0].id;
    // Unverified signal should never be classified.
    await db.query(
      `insert into signals (item_id, call_id, statement, kind, polarity, specific, novel, major, quote, quote_verified, status)
       values ('i1', $1, 'Unverified claim.', 'fact', 'neutral', false, true, false, 'nope', false, 'unverified')`,
      [callId],
    );
    const s3 = (
      await db.query(
        `insert into signals (item_id, call_id, statement, kind, polarity, specific, novel, major, quote, quote_verified, status, created_at)
         values ('i3', $1, 'Bank of England cut Bank Rate by 25 bps.', 'announcement', 'neutral', true, true, true, 'BoE cut rates.', true, 'ok', now() - interval '72 hours') returning id`,
        [callId],
      )
    ).rows[0].id;
    await db.query(
      `insert into signal_entities (signal_id, entity_id, role) values ($1, 'cg:solana', 'subject'), ($2, 'o:boe', 'subject')`,
      [s1, s3],
    );

    const requests: ClaudeRequest[] = [];
    const meta = { model: 'haiku-fake', duration_ms: 50, usage: { input_tokens: 20, output_tokens: 10 }, cost_usd: 0.001, error: null };
    const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
      requests.push(req);
      if (req.user.includes('Solana rallied')) {
        return {
          output: {
            markets: [
              { target: 'coin:solana', direction: 'up' },
              { target: 'cat:solana-ecosystem', direction: 'up' },
              { target: 'coin:hallucinated', direction: 'up' },
            ],
          },
          meta,
        };
      }
      if (req.user.includes('Bank of England cut')) {
        return { output: { markets: [{ target: 'rates', direction: 'down' }] }, meta };
      }
      return { output: { markets: [] }, meta };
    };

    // Default run: classifies recent ok signals (s1 and s2), skips old s3 and unverified.
    const r1 = await classifyOnce(db, { run });
    assert.deepEqual(
      { signals: r1.signals, classified: r1.classified, tags: r1.tags, empty: r1.empty, errors: r1.errors },
      { signals: 2, classified: 2, tags: 2, empty: 1, errors: 0 },
    );
    assert.equal(requests.length, 2);
    const enumTargets = (requests[0].schema as { properties: { markets: { items: { properties: { target: { enum: string[] } } } } } })
      .properties.markets.items.properties.target.enum;
    assert.ok(enumTargets.includes('coin:solana'));
    assert.ok(enumTargets.includes('coin:bitcoin'));
    assert.ok(enumTargets.includes('cat:solana-meme-coins'));

    assert.deepEqual(
      (await db.query('select signal_id::text, target, direction, prompt_version from signal_markets order by signal_id, target')).rows,
      [
        { signal_id: String(s1), target: 'cat:solana-ecosystem', direction: 'up', prompt_version: 'v1' },
        { signal_id: String(s1), target: 'coin:solana', direction: 'up', prompt_version: 'v1' },
      ],
    );

    // Idempotency: second default run makes 0 calls (s2 had empty markets and is still skipped).
    requests.length = 0;
    const r2 = await classifyOnce(db, { run });
    assert.equal(r2.signals, 0);
    assert.equal(requests.length, 0);

    // Backfill with source filter that does not match s3 ('cd') classifies 0.
    const r3 = await classifyOnce(db, { backfill: true, source: 'cd', run });
    assert.equal(r3.signals, 0);

    // Backfill with source 'boe' classifies s3.
    const r4 = await classifyOnce(db, { backfill: true, source: 'boe', run });
    assert.deepEqual({ signals: r4.signals, classified: r4.classified, tags: r4.tags }, { signals: 1, classified: 1, tags: 1 });
    assert.deepEqual(
      (await db.query('select target, direction from signal_markets where signal_id = $1', [s3])).rows,
      [{ target: 'rates', direction: 'down' }],
    );

    // Backfill again is idempotent.
    requests.length = 0;
    const r5 = await classifyOnce(db, { backfill: true, run });
    assert.equal(r5.signals, 0);
    assert.equal(requests.length, 0);
  } finally {
    await db.end();
  }
});
