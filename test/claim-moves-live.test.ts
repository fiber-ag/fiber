import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSchema } from './schema.ts';

test('a claim that stops being live loses its price moves', () => withSchema('claim_moves_live', async (db) => {
  await db.query(`
    insert into claims (id, statement, certainty, first_said_at) values
      (1, 'stays live', 'likely', '2025-01-02T10:00:00Z'),
      (2, 'retracted', 'likely', '2025-01-02T10:00:00Z'),
      (3, 'merged', 'likely', '2025-01-02T10:00:00Z');
    insert into claim_moves (claim_id, target, "window", start_price, end_price, pct_move, benchmark, benchmark_pct, data_source)
      select id, 'coin:solana', '1h', 100, 110, 10, 'bitcoin', 1, 'coins' from claims;`);
  await db.query(`update claims set status = 'retracted' where id = 2`);
  await db.query(`update claims set status = 'merged' where id = 3`);
  await db.query(`update claims set certainty = 'certain' where id = 1`);
  const { rows } = await db.query(`select claim_id::int from claim_moves order by claim_id`);
  assert.deepEqual(rows, [{ claim_id: 1 }]);
}));
