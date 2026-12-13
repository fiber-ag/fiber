import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceName } from '../web/lib/format.ts';
import { addRun } from '../web/lib/video-runs.ts';
import { getVideo, listVideos, videoClaimTimes, videoSegments } from '../web/lib/videos.ts';
import { withSchema } from './schema.ts';

const A = 'AAAAAAAAAAA', B = 'BBBBBBBBBBB', C = 'CCCCCCCCCCC', D = 'DDDDDDDDDDD', E = 'EEEEEEEEEEE';
const url = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const LIVE = '11111111-1111-4111-8111-111111111111';

async function seed(db: any) {
  await db.query(`insert into sources (id, kind, url, tier) values ('yt-bloomberg', 'rss', 'https://www.youtube.com/feeds/videos.xml?channel_id=x', 1)`);
  // Links: A runs on the box, B waits, C is done by the box.
  for (const [i, id] of [A, B, C].entries()) {
    await addRun(db, url(id), id === A);
    await db.query(`update videos set requested_at = '2026-12-12T10:00:00Z'::timestamptz + $2 * interval '1 minute' where video_id = $1`, [id, i]);
  }
  await db.query(`insert into stream_sessions (id, source_id, video_id, kind, status, started_at) values ($1, 'youtube-links', $2, 'video', 'live', now())`, [LIVE, A]);
  await db.query(`insert into box_status (box_id, at, payload) values ('monash', now(), $1)`,
    [JSON.stringify({ running: [{ session_id: LIVE, kind: 'video', video_id: A, progress: { read_s: 600, duration_s: 2400 } }] })]);
  const done = (await db.query(`insert into stream_sessions (source_id, video_id, kind, status, started_at, asr_model) values ('youtube-links', $1, 'video', 'stopped', '2026-11-20T15:00:00Z', 'large-v3') returning id`, [C])).rows[0].id;
  await db.query(`update videos set status = 'fetched', session_id = $2, title = 'Fed chair interview', channel = 'Bloomberg Television', description = '00:10 - Jay Powell, Fed', duration_s = 1800, published_at = '2026-11-20T15:00:00Z' where video_id = $1`, [C, done]);
  await db.query(`insert into stream_segments (session_id, seq, t0, t1, text, speaker, windowed) values ($1, 2, 12, 20, 'Rates stay.', 'S2', true), ($1, 1, 0, 12, 'Welcome back.', 'S1', true)`, [done]);
  await db.query(`insert into stream_speakers (session_id, label, name, role, method, confidence, evidence) values ($1, 'S2', 'Jay Powell', 'Fed', 'description', 0.8, '00:10 - Jay Powell, Fed'), ($1, 'S1', null, null, null, null, null), ($1, 'S3', null, null, null, null, null)`, [done]);
  await db.query(`update stream_speakers set merged_into = 'S1' where label = 'S3'`);
  // A promo voice is nobody speaking, so it is not counted among the speakers.
  await db.query(`insert into stream_speakers (session_id, label, promo) values ($1, 'S4', true)`, [done]);
  // D was read from YouTube's captions before links existed, and is kept under its channel's source. E failed on the box three times.
  const caps = (await db.query(`insert into stream_sessions (source_id, video_id, kind, status, started_at, asr_model) values ('yt-bloomberg', $1, 'video', 'stopped', '2026-12-01T09:00:00Z', 'youtube-captions:auto') returning id`, [D])).rows[0].id;
  await db.query(`insert into videos (video_id, source_id, title, origin, status, session_id, published_at, requested_at, duration_s) values ($1, 'yt-bloomberg', 'Markets wrap', 'link', 'fetched', $2, '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z', 600)`, [D, caps]);
  await addRun(db, url(E), false);
  await db.query(`update videos set status = 'error', attempts = 3, error = 'Sign in to confirm you are not a bot', requested_at = '2026-12-10T10:00:00Z' where video_id = $1`, [E]);
  // One live claim and one retracted claim rest on what was said in C.
  const ep = (await db.query(`insert into episodes (source_id, kind, url, title, stream_session_id) values ('youtube-links', 'stream', $1, 't', $2) returning id`, [url(C), done])).rows[0].id;
  const span = async (ord: number, t0: number) => (await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, t0, t1, said_at) values ($1, $2, 'x', 0, 1, $3::float8, $3::float8 + 5, now()) returning id`, [ep, ord, t0])).rows[0].id;
  const claim = async (status: string) => (await db.query(`insert into claims (statement, stance, certainty, first_said_at, status) values ('Rates stay', null, 'certain', now(), $1) returning id`, [status])).rows[0].id;
  const [s1, s2] = [await span(0, 12), await span(1, 300)];
  const [live, gone] = [await claim('live'), await claim('retracted')];
  for (const [c, s] of [[live, s2], [live, s1], [gone, s1]]) {
    await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim', $1, 'evidenced_by', 'span', $2)`, [String(c), String(s)]);
  }
  return { done, caps, live: String(live) };
}

test('the videos page lists every video, open runs first, each with its state', async () => {
  await withSchema('videos_page', async (db) => {
    const ids = await seed(db);
    const all = await listVideos(db);
    assert.deepEqual(all.videos.map((v) => [v.videoId, v.state, v.by]), [
      [A, 'running', 'box'], [B, 'queued', 'box'], [C, 'done', 'box'], [E, 'failed', 'box'], [D, 'done', 'captions'],
    ]);
    assert.equal(all.total, 5);
    assert.equal('origin' in all.videos[0], false);
    assert.equal(all.more, false);
    assert.deepEqual(all.videos[0].progress, { readS: 600, durationS: 2400 });
    // Until the box reports a title a link has none; a video kept from before links is named by its channel's source.
    assert.deepEqual([all.videos[1].title, all.videos[1].channel], [null, null]);
    const c = all.videos[2];
    assert.deepEqual([c.title, c.channel, c.durationS, c.publishedAt, c.claims, c.speakers], ['Fed chair interview', 'Bloomberg Television', 1800, '2026-11-20T15:00:00.000Z', 1, 2]);
    assert.equal(all.videos[4].channel, sourceName('yt-bloomberg'));

    const read = await listVideos(db, { transcribed: true });
    assert.deepEqual([read.videos.map((v) => v.videoId), read.total], [[C, D], 2]);
    // Trying a failed run again puts it back in the queue with three fresh tries.
    assert.equal((await addRun(db, url(E), false)).result, 'requeued');
    const again = (await listVideos(db)).videos.find((v) => v.videoId === E);
    assert.deepEqual([again?.state, again?.attempts, again?.error], ['queued', 0, null]);
    assert.deepEqual((await listVideos(db, { q: 'fed CHAIR' })).videos.map((v) => v.videoId), [C]);
    assert.deepEqual((await listVideos(db, { q: '100%_' })).videos, []);
    const two = await listVideos(db, { limit: 2 });
    assert.deepEqual([two.videos.length, two.more], [2, true]);
    void ids;
  });
});

test('one video: its row, its transcript in order, and when each of its claims was said', async () => {
  await withSchema('videos_page_one', async (db) => {
    const ids = await seed(db);
    assert.equal(await getVideo(db, 'nope0000000'), null);
    const c = await getVideo(db, C);
    assert.deepEqual([c?.state, c?.sessionId, c?.description, c?.sourceId, c?.asrModel], ['done', ids.done, '00:10 - Jay Powell, Fed', 'youtube-links', 'large-v3']);
    // A running video has no transcript in Fiber yet: the session named is the one on the box.
    const a = await getVideo(db, A);
    assert.deepEqual([a?.state, a?.sessionId, a?.images, a?.progress], ['running', LIVE, true, { readS: 600, durationS: 2400 }]);
    assert.deepEqual((await getVideo(db, E))?.sessionId, null);
    // A run that used its three tries is failed and keeps what the last try reported, for the page to show beside "Try again".
    const e = await getVideo(db, E);
    assert.deepEqual([e?.state, e?.attempts, e?.error], ['failed', 3, 'Sign in to confirm you are not a bot']);

    assert.deepEqual(await videoSegments(db, ids.done), [{ t0: 0, t1: 12, text: 'Welcome back.', speaker: 'S1' }, { t0: 12, t1: 20, text: 'Rates stay.', speaker: 'S2' }]);
    // A claim is placed at the earliest moment it rests on; a retracted claim is not listed.
    assert.deepEqual([...(await videoClaimTimes(db, ids.done))], [[ids.live, 12]]);
    assert.deepEqual([...(await videoClaimTimes(db, ids.caps))], []);
  });
});
