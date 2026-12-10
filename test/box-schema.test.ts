import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSchema } from './schema.ts';

const seed = async (db: import('../src/db/pool.ts').Db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('yt', 'stream', 'u', 1)`);
  return (await db.query(`insert into stream_sessions (source_id, video_id, status) values ('yt', 'v1', 'live') returning id`)).rows[0].id;
};

test('a speaker row can exist without a name', async () => {
  await withSchema('box_speaker', async (db) => {
    const id = await seed(db);
    await db.query(`insert into stream_speakers (session_id, label) values ($1, 'S1')`, [id]);
    await db.query(`insert into stream_speakers (session_id, label, method, merged_into) values ($1, 'S3', 'caption', 'S2')`, [id]);
    const { rows } = await db.query(`select label, name, evidence, method, merged_into from stream_speakers order by label`);
    assert.deepEqual(rows, [
      { label: 'S1', name: null, evidence: null, method: null, merged_into: null },
      { label: 'S3', name: null, evidence: null, method: 'caption', merged_into: 'S2' },
    ]);
  });
});

test('stream sources default to enabled with priority from tier', async () => {
  await withSchema('box_defaults', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('a', 'stream', 'u', 1)`);
    const { rows } = await db.query(`select stream_enabled, stream_priority from sources where id = 'a'`);
    assert.deepEqual(rows, [{ stream_enabled: true, stream_priority: null }]);
    assert.equal((await db.query(`select slots from box_settings where box_id = 'monash'`)).rows[0].slots, 5);
  });
});

test('stream sessions carry an end time', async () => {
  await withSchema('box_ended', async (db) => {
    const id = await seed(db);
    await db.query(`update stream_sessions set ended_at = now() where id = $1`, [id]);
    assert.equal((await db.query(`select ended_at is not null as e from stream_sessions`)).rows[0].e, true);
    await db.query(`insert into box_status (box_id, at, payload) values ('monash', now(), '{}')`);
  });
});

test('box_settings refuses negative slots', async () => {
  await withSchema('box_slots', async (db) => {
    await assert.rejects(() => db.query(`insert into box_settings (box_id, slots) values ('x', -1)`), /check/);
  });
});
