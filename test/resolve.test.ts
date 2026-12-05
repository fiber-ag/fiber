import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool, type Db } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { pendingPairs } from '../src/pipeline/resolve.ts';

async function withDb(name: string, fn: (db: Db) => Promise<void>) {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = `${name}_test_${process.pid}`;
  await admin.query(`create schema ${schema}`);
  // public holds pg_trgm's similarity().
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s-a', 'rss', 'https://a.example/feed', 1), ('s-b', 'rss', 'https://b.example/feed', 1), ('s-c', 'rss', 'https://c.example/feed', 1);
      insert into entities (id, type, name) values ('cg:bitcoin', 'asset', 'Bitcoin'), ('cg:solana', 'asset', 'Solana'), ('p:musk', 'person', 'Elon Musk'), ('p:x', 'person', 'Analyst X');
    `);
    await fn(db);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T10:00:00Z');
const at = (days: number) => new Date(T0 + days * DAY).toISOString();

// One arguments call, one episode per claim unless shared; evidence span carries `spanText`.
async function seedClaim(db: Db, o: { id: number; statement: string; day: number; call: number; about?: string[]; spanText?: string; source?: string; stance?: string; voice?: string }) {
  await db.query(
    `insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id) values ($1::bigint, 'arguments', 'v1', 'test', '', 'episode', $1::text)
     on conflict (id) do nothing`, [o.call]);
  const ep = (await db.query(
    `insert into episodes (source_id, kind, url, title) values ($1, 'article', $2, $3) returning id`,
    [o.source ?? 's-a', `https://${o.source ?? 's-a'}.example/${o.id}`, `${o.source ?? 's-a'} story ${o.id}`])).rows[0].id;
  const text = o.spanText ?? o.statement;
  const span = (await db.query(
    `insert into spans (episode_id, ord, text, char_start, char_end, said_at) values ($1, 0, $2, 0, $3, $4) returning id`,
    [ep, text, text.length, at(o.day)])).rows[0].id;
  await db.query(
    `insert into claims (id, statement, stance, certainty, first_said_at, call_id) values ($1, $2, $3, 'likely', $4, $5)`,
    [o.id, o.statement, o.stance ?? 'neutral', at(o.day), o.call]);
  for (const e of o.about ?? ['cg:bitcoin']) {
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id) values ('claim', $1, 'about', 'entity', $2, $3)`, [String(o.id), e, o.call]);
  }
  await db.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, call_id) values ('claim', $1, 'evidenced_by', 'span', $2, $3, $4)`,
    [String(o.id), String(span), JSON.stringify({ quote: text.slice(0, 40), attribution: 'reported', speaker_name: o.voice ?? null }), o.call]);
  if (o.voice) await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id, call_id) values ('entity', $1, 'voices', 'claim', $2, $3)`, [o.voice, String(o.id), o.call]);
  return String(span);
}

const call = (db: Db, subject: string, error: string | null) =>
  db.query(`insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id, error) values ('resolve', 'v1', 'test', '', 'pair', $1, $2)`, [subject, error]);

const PASSAGE = 'The exchange confirmed on Tuesday that withdrawals were paused for nine hours while engineers rotated hot wallet keys after an internal audit flagged an unusual signing pattern across several custody clusters.';

test('pendingPairs finds same-entity pairs within 7 days and skips same-call, linked and far-apart claims', async () => {
  await withDb('resolve_pairs', async (db) => {
    await seedClaim(db, { id: 1, call: 101, day: 0, statement: 'Elon Musk says Bitcoin remains safe for now amid quantum concerns' });
    await seedClaim(db, { id: 2, call: 102, day: 1, statement: "Elon Musk says bitcoin holders' coins are safe for now amid the quantum concerns" });
    await seedClaim(db, { id: 3, call: 103, day: 0, statement: 'CoinShares says bitcoin could trade between $60,000 and $90,000 in 2027' });
    await seedClaim(db, { id: 4, call: 103, day: 0, statement: 'CoinShares says bitcoin could trade between $60,000 and $90,000 in 2027' });
    await seedClaim(db, { id: 5, call: 105, day: 0, statement: 'Strategy will keep buying BTC every week through the downturn' });
    await seedClaim(db, { id: 6, call: 106, day: 10, statement: 'Strategy will keep buying BTC every week through the downturn' });
    await seedClaim(db, { id: 7, call: 107, day: 0, statement: 'Glassnode reports dormant miner wallets moved coins on Thursday' });
    await seedClaim(db, { id: 8, call: 108, day: 0, about: ['cg:solana'], statement: 'Glassnode reports dormant miner wallets moved coins on Thursday' });
    await seedClaim(db, { id: 9, call: 109, day: 0, statement: 'Bernstein expects ETF inflows to recover by spring' });
    await seedClaim(db, { id: 10, call: 110, day: 0, statement: 'Bernstein expects ETF inflows to recover by spring' });
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', '10', 'supports', 'claim', '9')`);
    await seedClaim(db, { id: 11, call: 111, day: 0, statement: 'Kraken paused withdrawals', spanText: PASSAGE });
    await seedClaim(db, { id: 12, call: 112, day: 2, statement: 'An exchange halted payouts during a key rotation', spanText: PASSAGE });

    assert.deepEqual(await pendingPairs(db, 'v1', null), [['1', '2'], ['11', '12']]);
    await call(db, '1:2', null);
    assert.deepEqual(await pendingPairs(db, 'v1', null), [['11', '12']], 'a resolved pair is not pending');
    for (let i = 0; i < 3; i++) await call(db, '11:12', 'boom');
    assert.deepEqual(await pendingPairs(db, 'v1', null), [], 'a pair that failed 3 times is given up');
    assert.deepEqual(await pendingPairs(db, 'v2', 1), [['1', '2']], 'a new prompt version re-checks, limited');
  });
});
