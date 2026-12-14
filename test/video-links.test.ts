import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LINKS_SOURCE, PLAN_VIDEOS_SQL, addLink, cancelLink, linkQueue, removeLink, youtubeVideoId } from '../src/videos/links.ts';
import { removeRun } from '../web/lib/video-runs.ts';
import { withSchema } from './schema.ts';

const ID = 'abc123DEF_-';
const row = async (db: any, id = ID) => (await db.query('select * from videos where video_id = $1', [id])).rows[0];

test('youtubeVideoId reads one video from the link forms YouTube uses and nothing else', () => {
  for (const u of [`https://www.youtube.com/watch?v=${ID}`, `https://youtube.com/watch?v=${ID}&t=42s`, `https://m.youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}`, `https://youtu.be/${ID}?si=x`, `https://www.youtube.com/live/${ID}`, `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/watch?v=${ID}&list=PL1`]) assert.equal(youtubeVideoId(u), ID, u);
  for (const u of ['https://www.youtube.com/@solana', 'https://www.youtube.com/playlist?list=PL1', 'https://vimeo.com/1', 'nope', '',
    'https://www.youtube.com/watch?v=short', `https://evil.example/watch?v=${ID}`, `https://notyoutube.com/watch?v=${ID}`,
    'https://www.youtube.com/@Bloomberg_Live/live']) assert.equal(youtubeVideoId(u), null, u);
});

test('addLink queues a new link under the links source', () => withSchema('vl_add', async (db) => {
  const url = `https://youtu.be/${ID}`;
  assert.deepEqual(await addLink(db, url, { images: true }), { videoId: ID, result: 'queued' });
  const v = await row(db);
  assert.equal(v.source_id, LINKS_SOURCE);
  assert.equal(v.origin, 'link');
  assert.equal(v.status, 'pending');
  assert.equal(v.title, `https://www.youtube.com/watch?v=${ID}`);
  assert.equal(v.images, true);
  assert.ok(v.requested_at instanceof Date);
  assert.equal((await db.query(`select kind from sources where id = $1`, [LINKS_SOURCE])).rows[0].kind, 'video');
  // A second add of a link still waiting changes nothing but the picture option.
  assert.deepEqual(await addLink(db, url), { videoId: ID, result: 'queued' });
  assert.equal((await db.query('select count(*)::int n from videos')).rows[0].n, 1);
  assert.equal((await row(db)).images, false);
}));

test('addLink leaves a fetched video alone and requeues a failed or cancelled one', () => withSchema('vl_again', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('chan', 'rss', 'https://example.com/c', 2)`);
  await db.query(`insert into videos (video_id, source_id, title, status, attempts, error, origin) values
    ('fetched0000', 'chan', 'Done', 'fetched', 0, null, 'link'),
    ('failed00000', 'youtube-links', 'F', 'error', 3, 'boom', 'link'),
    ('cancelled00', 'youtube-links', 'C', 'cancelled', 1, null, 'link')`);
  const add = (id: string) => addLink(db, `https://www.youtube.com/watch?v=${id}`);
  assert.equal((await add('fetched0000')).result, 'already_fetched');
  assert.equal((await row(db, 'fetched0000')).status, 'fetched');
  for (const id of ['failed00000', 'cancelled00']) {
    assert.equal((await add(id)).result, 'requeued');
    const v = await row(db, id);
    assert.deepEqual([v.status, v.attempts, v.error], ['pending', 0, null]);
    assert.ok(v.requested_at instanceof Date);
  }
}));

test('addLink refuses anything that is not one YouTube video', () => withSchema('vl_bad', async (db) => {
  for (const u of ['https://www.youtube.com/@solana', 'https://www.youtube.com/playlist?list=PL1', 'https://vimeo.com/1', 'nope'])
    await assert.rejects(() => addLink(db, u), /not a YouTube video URL/);
  assert.equal((await db.query('select count(*)::int n from videos')).rows[0].n, 0);
}));

test('cancelLink cancels a waiting link only', () => withSchema('vl_cancel', async (db) => {
  await addLink(db, `https://youtu.be/${ID}`);
  await db.query(`insert into videos (video_id, source_id, title, status, origin) values ('fetched0000', 'youtube-links', 'Done', 'fetched', 'link')`);
  assert.equal(await cancelLink(db, ID), true);
  assert.equal((await row(db)).status, 'cancelled');
  assert.equal(await cancelLink(db, ID), false);
  assert.equal(await cancelLink(db, 'fetched0000'), false);
  assert.equal((await row(db, 'fetched0000')).status, 'fetched');
  assert.equal(await cancelLink(db, 'missing'), false);
}));

for (const [name, remove] of [['removeLink', removeLink], ['removeRun (web)', removeRun]] as const) {
  test(`${name} deletes only a cancelled or failed link with no transcript that the box is not running`, () => withSchema(`vl_remove_${name.length}`, async (db) => {
    const SID = '22222222-2222-4222-8222-222222222222';
    await db.query(`insert into stream_sessions (id, source_id, video_id, kind, status, started_at) values ($1, 'youtube-links', 'runningCanc', 'video', 'live', now())`, [SID]);
    await addLink(db, `https://youtu.be/${ID}`);
    await db.query(`insert into videos (video_id, source_id, title, status, attempts, session_id, origin) values
      ('cancelled00', 'youtube-links', 'C', 'cancelled', 0, null, 'link'),
      ('failed00000', 'youtube-links', 'F', 'error', 3, null, 'link'),
      ('blocked0000', 'youtube-links', 'B', 'blocked', 1, null, 'link'),
      ('retrying000', 'youtube-links', 'R', 'error', 1, null, 'link'),
      ('fetched0000', 'youtube-links', 'D', 'fetched', 0, null, 'link'),
      ('rerunCancel', 'youtube-links', 'X', 'cancelled', 0, $1, 'link'),
      ('runningCanc', 'youtube-links', 'Y', 'cancelled', 0, null, 'link')`, [SID]);
    for (const id of ['cancelled00', 'failed00000', 'blocked0000']) assert.equal(await remove(db, id), true, id);
    // Waiting, retrying, done, holding an earlier run's transcript, or still on the box: kept.
    for (const id of [ID, 'retrying000', 'fetched0000', 'rerunCancel', 'runningCanc', 'missing']) assert.equal(await remove(db, id), false, id);
    assert.deepEqual((await db.query('select video_id from videos order by video_id')).rows.map((r: any) => r.video_id),
      [ID, 'fetched0000', 'rerunCancel', 'retrying000', 'runningCanc'].sort());
  }));
}

test('the plan query offers waiting links oldest first, and the queue lists every link with its session', () => withSchema('vl_plan', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('chan', 'rss', 'https://example.com/c', 2)`);
  await db.query(`insert into videos (video_id, source_id, title, status, attempts, origin, images, requested_at) values
    ('second', 'youtube-links', 'B', 'pending', 0, 'link', true, '2026-12-02T00:00:00Z'),
    ('first', 'youtube-links', 'A', 'error', 2, 'link', false, '2026-12-01T00:00:00Z'),
    ('spent', 'youtube-links', 'S', 'error', 3, 'link', false, '2026-11-01T00:00:00Z'),
    ('gone', 'youtube-links', 'G', 'cancelled', 0, 'link', false, '2026-11-01T00:00:00Z'),
    ('done', 'youtube-links', 'D', 'fetched', 0, 'link', false, '2026-11-01T00:00:00Z')`);
  const plan = (await db.query(PLAN_VIDEOS_SQL)).rows;
  assert.deepEqual(plan.map((v: any) => [v.video_id, v.source_id, v.url, v.images]), [
    ['first', 'youtube-links', 'https://www.youtube.com/watch?v=first', false],
    ['second', 'youtube-links', 'https://www.youtube.com/watch?v=second', true]]);
  await db.query(`insert into stream_sessions (source_id, video_id, kind, status) values ('youtube-links', 'second', 'video', 'live')`);
  const q = await linkQueue(db);
  assert.deepEqual(q.map((v) => v.video_id).sort(), ['done', 'first', 'gone', 'second', 'spent']);
  assert.equal(q.find((v) => v.video_id === 'second')!.session_status, 'live');
  assert.equal(q.find((v) => v.video_id === 'first')!.session_status, null);
}));

test('migration 047 keeps only what was read: unread channel uploads go, read ones become ordinary videos, channels lose the speech switch', () => withSchema('vl_047', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier, speech) values ('chan', 'rss', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCx', 2, true), ('live', 'stream', 'https://www.youtube.com/@x/live', 2, true)`);
  const sid = (await db.query(`insert into stream_sessions (source_id, video_id, kind, status) values ('chan', 'read0000000', 'video', 'stopped') returning id`)).rows[0].id;
  await db.query(`insert into videos (video_id, source_id, title, status, origin, session_id, listed_at) values
    ('read0000000', 'chan', 'Read', 'fetched', 'listed', $1, '2026-11-01T00:00:00Z'),
    ('blocked0000', 'chan', 'Refused by YouTube', 'blocked', 'listed', null, '2026-11-02T00:00:00Z'),
    ('waiting0000', 'chan', 'Never fetched', 'pending', 'listed', null, '2026-11-03T00:00:00Z'),
    ('nocaps00000', 'chan', 'No captions', 'no_captions', 'listed', null, '2026-11-04T00:00:00Z')`, [sid]);
  await addLink(db, `https://youtu.be/${ID}`);
  await db.query(readFileSync(new URL('../db/migrations/047_videos_links_only.sql', import.meta.url), 'utf8'));
  assert.deepEqual((await db.query(`select video_id, origin, status, session_id, requested_at from videos where source_id = 'chan'`)).rows,
    [{ video_id: 'read0000000', origin: 'link', status: 'fetched', session_id: sid, requested_at: new Date('2026-11-01T00:00:00Z') }]);
  assert.equal((await row(db)).status, 'pending');
  assert.deepEqual((await db.query('select id, speech from sources where id in ($1, $2) order by id', ['chan', 'live'])).rows, [{ id: 'chan', speech: false }, { id: 'live', speech: true }]);
  await db.query(`insert into videos (video_id, source_id, title) values ('default0000', 'youtube-links', 'D')`);
  assert.equal((await row(db, 'default0000')).origin, 'link');
}));
