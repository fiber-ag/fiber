import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { desksOnce } from '../src/desks.ts';
import type { ClaimDraft } from '../src/claim.ts';
import type { ClaudeRequest, ClaudeResult } from '../src/llm.ts';

const meta = (error: string | null = null) => ({ model: 'fake', duration_ms: 10, usage: { input_tokens: 1 }, cost_usd: 0.01, error });
const draft = (over: Partial<ClaimDraft>): ClaimDraft => ({
  speaker: { entity_id: null, name: null, role: null },
  attribution: 'primary',
  entity: 'cg:solana' as ClaimDraft['entity'],
  target: 'price',
  claim: 'c',
  quote: 'q',
  stance: 'bullish',
  certainty: 'certain',
  condition: null,
  prediction: null,
  metadata: {},
  ...over,
});

// Answers by item title, and records every request so the test can see what each desk was asked.
function fakeModel(answers: Record<string, ClaimDraft[] | 'fail'>) {
  const seen: ClaudeRequest[] = [];
  const run = async (req: ClaudeRequest): Promise<ClaudeResult> => {
    seen.push(req);
    const title = /^Title: (.*)$/m.exec(req.user)![1];
    const a = answers[title];
    return a === 'fail' ? { output: null, meta: meta('rate limited') } : { output: { claims: a ?? [] }, meta: meta() };
  };
  return { run, seen };
}

test('crypto desk routes by entity, files grounded claims, drops the rest, and is idempotent', async () => {
  const db = makePool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  try {
    await migrate(db);
    await db.query('truncate claim_resolutions, claims, signal_markets, labels, signal_entities, signals, llm_calls, item_mentions, items, stream_speakers, stream_segments, stream_sessions, entity_aliases, entities, sources cascade');
    await db.query(`insert into sources (id, kind, url, tier) values ('cd', 'rss', 'https://example.com', 1), ('bbg', 'stream', 'https://youtube.com/x', 1)`);
    await db.query(`insert into entities (id, type, name) values ('cg:solana', 'asset', 'Solana'), ('o:spacex', 'org', 'SpaceX'), ('p:anatoly', 'person', 'Anatoly Yakovenko')`);
    const session = (await db.query(`insert into stream_sessions (source_id, video_id, status) values ('bbg', 'x', 'live') returning id`)).rows[0].id;
    await db.query(`insert into stream_speakers (session_id, label, name, role, entity_id, evidence) values ($1, 'S2', 'Anatoly Yakovenko', 'Co-founder, Solana', 'p:anatoly', 'intro')`, [session]);
    await db.query(
      `insert into items (id, source_id, url, title, body, published_at, triage, stream_session_id) values
        ('rss', 'cd', 'https://example.com/1', 'SOL call', 'Jane Doe said SOL will hit $500 by June.', '2026-12-01T10:00:00Z', 'in', null),
        ('space', 'cd', 'https://example.com/2', 'SpaceX', 'SpaceX earnings will double.', '2026-12-01T10:00:00Z', 'in', null),
        ('bad', 'cd', 'https://example.com/3', 'Bad row', 'SOL is fine.', '2026-12-01T10:00:00Z', 'in', null),
        ('down', 'cd', 'https://example.com/4', 'Outage', 'SOL is down.', '2026-12-01T10:00:00Z', 'in', null),
        ('tv', 'bbg', 'https://www.youtube.com/watch?v=x&t=600', 'Live', '[00:00 S1] welcome back\n[01:05 S2] Solana will flip Ethereum on volume next year', '2026-12-01T12:00:00Z', 'in', $1)`,
      [session],
    );
    await db.query(`insert into item_mentions (item_id, entity_id, alias) values
      ('rss', 'cg:solana', 'SOL'), ('space', 'o:spacex', 'SpaceX'), ('bad', 'cg:solana', 'SOL'), ('down', 'cg:solana', 'SOL'), ('tv', 'cg:solana', 'Solana')`);

    const { run, seen } = fakeModel({
      'SOL call': [
        draft({
          speaker: { entity_id: null, name: 'Jane Doe', role: null },
          claim: 'Jane Doe says SOL will hit $500 by June',
          quote: 'SOL will hit $500 by June',
          prediction: { type: 'price', asset: 'cg:solana' as ClaimDraft['entity'], threshold: { direction: 'up', value: 500, unit: 'usd' }, target_time: '2027-06-30' },
        }),
        draft({ quote: 'SOL will hit $1000' }),
      ],
      'Bad row': [draft({ quote: 'SOL is fine' }), draft({ quote: 'SOL is fine', stance: 'moon' as ClaimDraft['stance'] })],
      Outage: 'fail',
      Live: [draft({ speaker: { entity_id: null, name: 'Someone Else', role: null }, quote: 'Solana will flip Ethereum on volume', target: 'volume' })],
    });

    assert.deepEqual(await desksOnce(db, { run }), { crypto: { calls: 4, errors: 2, filed: 2, dropped: 1, cost_usd: 0.04 } });
    assert.ok(!seen.some((r) => r.user.includes('Title: SpaceX')), 'an item with no asset never reaches the crypto desk');
    assert.ok(seen.find((r) => r.user.includes('Title: Live'))!.user.includes('[01:05 S2 = Anatoly Yakovenko, Co-founder, Solana]'), 'named voices are shown to the model');

    const claims = (await db.query(
      `select item_id, speaker_entity_id, speaker_name, target, quote_at_s, said_at, target_time::text, prediction->>'type' as type
       from claims order by item_id`,
    )).rows;
    assert.deepEqual(claims, [
      { item_id: 'rss', speaker_entity_id: null, speaker_name: 'Jane Doe', target: 'price', quote_at_s: null, said_at: new Date('2026-12-01T10:00:00Z'), target_time: '2027-06-30', type: 'price' },
      { item_id: 'tv', speaker_entity_id: 'p:anatoly', speaker_name: 'Anatoly Yakovenko', target: 'volume', quote_at_s: 665, said_at: new Date('2026-12-01T12:01:05Z'), target_time: null, type: null },
    ]);

    const calls = (await db.query(`select item_id, step, prompt_version, error from llm_calls order by item_id`)).rows;
    assert.deepEqual(calls.map((c) => [c.item_id, c.step, c.prompt_version, c.error?.split(':')[0] ?? null]), [
      ['bad', 'desk:crypto', 'v1', 'store failed'],
      ['down', 'desk:crypto', 'v1', 'rate limited'],
      ['rss', 'desk:crypto', 'v1', null],
      ['tv', 'desk:crypto', 'v1', null],
    ]);

    assert.deepEqual(await desksOnce(db, { run }), { crypto: { calls: 2, errors: 2, filed: 0, dropped: 0, cost_usd: 0.02 } }, 'only failed items are retried');
    await desksOnce(db, { run });
    assert.deepEqual(await desksOnce(db, { run }), { crypto: { calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 } }, 'a failing item stops after 3 calls');
    assert.equal((await db.query('select count(*)::int as n from claims')).rows[0].n, 2);
  } finally {
    await db.end();
  }
});
