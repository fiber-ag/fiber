import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LINKS_SOURCE, PLAN_VIDEOS_SQL, addLink, cancelLink, linkQueue, youtubeVideoId } from '../src/videos/links.ts';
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

test('addLink leaves a fetched video alone, requeues a failed or cancelled one, and converts a listed one', () => withSchema('vl_again', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('chan', 'rss', 'https://example.com/c', 2)`);
  await db.query(`insert into videos (video_id, source_id, title, status, attempts, error, origin) values
    ('fetched0000', 'chan', 'Done', 'fetched', 0, null, 'listed'),
    ('failed00000', 'youtube-links', 'F', 'error', 3, 'boom', 'link'),
    ('cancelled00', 'youtube-links', 'C', 'cancelled', 1, null, 'link'),
    ('listed00000', 'chan', 'Listed talk', 'pending', 0, null, 'listed')`);
  const add = (id: string) => addLink(db, `https://www.youtube.com/watch?v=${id}`);
  assert.equal((await add('fetched0000')).result, 'already_fetched');
  assert.deepEqual([(await row(db, 'fetched0000')).origin, (await row(db, 'fetched0000')).status], ['listed', 'fetched']);
  for (const id of ['failed00000', 'cancelled00']) {
    assert.equal((await add(id)).result, 'requeued');
    const v = await row(db, id);
    assert.deepEqual([v.status, v.attempts, v.error], ['pending', 0, null]);
    assert.ok(v.requested_at instanceof Date);
  }
  assert.equal((await add('listed00000')).result, 'converted');
  const l = await row(db, 'listed00000');
  assert.deepEqual([l.origin, l.source_id, l.title, l.status], ['link', 'chan', 'Listed talk', 'pending']);
}));

test('addLink refuses anything that is not one YouTube video', () => withSchema('vl_bad', async (db) => {
  for (const u of ['https://www.youtube.com/@solana', 'https://www.youtube.com/playlist?list=PL1', 'https://vimeo.com/1', 'nope'])
    await assert.rejects(() => addLink(db, u), /not a YouTube video URL/);
  assert.equal((await db.query('select count(*)::int n from videos')).rows[0].n, 0);
}));

test('cancelLink cancels a waiting link only', () => withSchema('vl_cancel', async (db) => {
  await addLink(db, `https://youtu.be/${ID}`);
  await db.query(`insert into sources (id, kind, url, tier) values ('chan', 'rss', 'https://example.com/c', 2)`);
  await db.query(`insert into videos (video_id, source_id, title, status, origin) values ('fetched0000', 'youtube-links', 'Done', 'fetched', 'link'), ('listed00000', 'chan', 'L', 'pending', 'listed')`);
  assert.equal(await cancelLink(db, ID), true);
  assert.equal((await row(db)).status, 'cancelled');
  assert.equal(await cancelLink(db, ID), false);
  assert.equal(await cancelLink(db, 'fetched0000'), false);
  assert.equal((await row(db, 'fetched0000')).status, 'fetched');
  assert.equal(await cancelLink(db, 'listed00000'), false);
  assert.equal(await cancelLink(db, 'missing'), false);
}));

test('the plan query offers waiting links oldest first, and the queue lists every link with its session', () => withSchema('vl_plan', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('chan', 'rss', 'https://example.com/c', 2)`);
  await db.query(`insert into videos (video_id, source_id, title, status, attempts, origin, images, requested_at) values
    ('second', 'youtube-links', 'B', 'pending', 0, 'link', true, '2026-12-02T00:00:00Z'),
    ('first', 'youtube-links', 'A', 'error', 2, 'link', false, '2026-12-01T00:00:00Z'),
    ('spent', 'youtube-links', 'S', 'error', 3, 'link', false, '2026-11-01T00:00:00Z'),
    ('gone', 'youtube-links', 'G', 'cancelled', 0, 'link', false, '2026-11-01T00:00:00Z'),
    ('done', 'youtube-links', 'D', 'fetched', 0, 'link', false, '2026-11-01T00:00:00Z'),
    ('listed', 'chan', 'L', 'pending', 0, 'listed', false, null)`);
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
