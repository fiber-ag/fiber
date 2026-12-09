import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSchema } from './schema.ts';

const claimOn = (call: string, extra = '') =>
  `insert into claims (statement, stance, certainty, first_said_at, call_id${extra ? ', ' + extra.split('|')[0] : ''})
   values ('s', null, 'likely', now(), ${call}${extra ? ', ' + extra.split('|')[1] : ''}) returning id`;

test('video claims view finds window claims of fetched videos only', async () => {
  await withSchema('videos_view', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('yt', 'rss', 'https://example.com/yt', 1)`);
    const sess = (await db.query(`insert into stream_sessions (source_id, video_id, status) values ('yt', 'v1', 'stopped') returning id`)).rows[0].id;
    await db.query(`insert into videos (video_id, source_id, title, status, session_id) values ('v1', 'yt', 'Talk', 'fetched', $1)`, [sess]);
    const vep = (await db.query(`insert into episodes (source_id, kind, url, title, stream_session_id) values ('yt', 'stream', 'u', 't', $1) returning id`, [sess])).rows[0].id;
    const oep = (await db.query(`insert into episodes (source_id, kind, url, title, stream_session_id) values ('yt', 'stream', 'u2', 't2', 'other') returning id`)).rows[0].id;
    const call = async (ep: string) => (await db.query(
      `insert into llm_calls (step, prompt_version, model, input, subject_kind, subject_id) values ('arguments', 'v', 'm', '', 'window', $1) returning id`, [`${ep}:0`])).rows[0].id;
    const vc = await call(vep);
    const oc = await call(oep);
    const a = (await db.query(claimOn(vc))).rows[0].id;
    await db.query(claimOn(oc));
    const { rows } = await db.query(`select claim_id, video_id, episode_id from video_claims`);
    assert.deepEqual(rows.map((r) => [String(r.claim_id), r.video_id, String(r.episode_id)]), [[String(a), 'v1', String(vep)]]);
  });
});

test('claims.kind must match prediction', async () => {
  await withSchema('videos_kind', async (db) => {
    await assert.rejects(() => db.query(claimOn('null', 'kind|\'prediction\'')), /claims_kind|check constraint/);
    await db.query(claimOn('null', 'kind|\'fact\''));
  });
});
