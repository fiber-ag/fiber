import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { addEdge } from '../src/graph.ts';

test('graph schema enforces relations, single active edges and claim status', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'graph_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    await db.query(`
      insert into sources (id, kind, url, tier) values ('s', 'rss', 'https://example.com/feed', 1);
      insert into items (id, source_id, url, title, body, triage) values ('i1', 's', 'https://example.com/i1', 't', '', 'in');
      insert into entities (id, type, name, meta) values
        ('cg:solana', 'asset', 'Solana', '{"coingecko_id":"solana","symbol":"SOL"}'),
        ('t:rates', 'topic', 'Rates', '{"market":"rates"}');
    `);
    const ep = await db.query(`insert into episodes (source_id, kind, url, title, published_at) values ('s','article','u','t',now()) returning id`);
    await db.query(`insert into episode_items (episode_id, item_id) values ($1, 'i1')`, [ep.rows[0].id]);
    await assert.rejects(() => db.query(`insert into episode_items (episode_id, item_id) values ($1, 'i1')`, [ep.rows[0].id]), /episode_items_item_id_key|duplicate key/);
    const span = await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, said_at) values ($1, 0, 'x', 0, 1, now()) returning id`, [ep.rows[0].id]);
    const c = await db.query(`insert into claims (statement, stance, stance_entity_id, certainty, first_said_at) values ('s','bullish','cg:solana','certain',now()) returning id, status`);
    await assert.rejects(() => db.query(`insert into claims (statement, stance, certainty, first_said_at) values ('s','bullish','certain',now())`), /claims_stance_pair/);
    assert.equal(c.rows[0].status, 'live');
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'about','entity','cg:solana')`, [c.rows[0].id]);
    await assert.rejects(() => db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'about','entity','cg:solana')`, [c.rows[0].id]), /edges_active/);
    await db.query(`update edges set retracted_at = now()`);
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'about','entity','cg:solana')`, [c.rows[0].id]);
    await assert.rejects(() => db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'likes','entity','x')`, [c.rows[0].id]), /edges_rel_check/);
    await assert.rejects(() => db.query(`update claims set status = 'gone'`), /claims_status_check/);
    await assert.rejects(() => db.query(`update spans set noise = 'spam' where id = $1`, [span.rows[0].id]), /spans_noise_check/);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});

test('in_story edge links a claim to a story', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/fiber_test');
  const admin = makePool(url.href);
  const schema = 'story_test_' + process.pid;
  await admin.query(`create schema ${schema}`);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const db = makePool(url.href);
  try {
    await migrate(db);
    const story = await db.query(`insert into stories (title, opened_at, last_claim_at) values ('Quantum threat', now(), now()) returning id`);
    const claim = await db.query(`insert into claims (statement, certainty, first_said_at) values ('s','certain',now()) returning id`);
    const tx = await db.connect();
    try {
      const id = await addEdge(tx, { src_kind: 'claim', src_id: String(claim.rows[0].id), rel: 'in_story', dst_kind: 'story', dst_id: String(story.rows[0].id) });
      assert.notEqual(id, null);
    } finally {
      tx.release();
    }
    await assert.rejects(() => db.query(`insert into stories (title, status, opened_at, last_claim_at) values ('x', 'merged', now(), now())`), /check/);
  } finally {
    await db.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
