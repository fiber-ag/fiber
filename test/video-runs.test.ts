import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addLink } from '../src/videos/links.ts';
import { boxHealth } from '../web/lib/box.ts';
import { addRun, cancelRun, listRuns } from '../web/lib/video-runs.ts';
import { withSchema } from './schema.ts';

const A = 'AAAAAAAAAAA', B = 'BBBBBBBBBBB', C = 'CCCCCCCCCCC', D = 'DDDDDDDDDDD', E = 'EEEEEEEEEEE';
const url = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const SID = '11111111-1111-4111-8111-111111111111';

test('the status page lists link runs with their state, the running one with how far the box has read', async () => {
  await withSchema('video_runs', async (db) => {
    assert.deepEqual(await listRuns(db), []);
    for (const [i, id] of [A, B, C, D, E].entries()) {
      await addRun(db, url(id), id === B);
      await db.query(`update videos set requested_at = '2026-12-12T10:00:00Z'::timestamptz + $2 * interval '1 minute' where video_id = $1`, [id, i]);
    }
    // A runs on the box, B waits, C failed once, D failed for good, E is done.
    await db.query(`insert into stream_sessions (id, source_id, video_id, kind, status, started_at) values ($1, 'youtube-links', $2, 'video', 'live', now())`, [SID, A]);
    await db.query(`update videos set title = 'Fed presser', channel = 'Bloomberg' where video_id = $1`, [A]);
    await db.query(`update videos set status = 'error', attempts = 1, error = 'yt-dlp: HTTP 429' where video_id = $1`, [C]);
    await db.query(`update videos set status = 'error', attempts = 3, error = 'the run ended before its speakers were separated' where video_id = $1`, [D]);
    await db.query(`update videos set status = 'fetched', title = 'Done talk', duration_s = 1800 where video_id = $1`, [E]);
    await db.query(`insert into box_status (box_id, at, payload) values ('monash', now(), $1)`,
      [JSON.stringify({ running: [{ session_id: SID, kind: 'video', video_id: A, progress: { read_s: 600, duration_s: 2400 } }, { session_id: 'x', kind: 'live', video_id: 'live1', progress: null }] })]);

    const runs = await listRuns(db);
    // Running first, then the queue in the order the box takes it, then what is over, newest first.
    assert.deepEqual(runs.map((r) => [r.videoId, r.state]), [[A, 'running'], [B, 'queued'], [C, 'queued'], [E, 'done'], [D, 'failed']]);
    assert.deepEqual(runs[0], {
      videoId: A, url: url(A), title: 'Fed presser', channel: 'Bloomberg', state: 'running', images: false, attempts: 0, error: null,
      requestedAt: '2026-12-12T10:00:00.000Z', progress: { readS: 600, durationS: 2400 }, sessionId: SID,
    });
    // Until the box reports a title, the row shows nothing made up.
    assert.deepEqual([runs[1].title, runs[1].images, runs[1].progress], [null, true, null]);
    assert.deepEqual([runs[2].error, runs[2].attempts], ['yt-dlp: HTTP 429', 1]);

    // Cancel takes a waiting run out; a finished one cannot be cancelled.
    assert.equal(await cancelRun(db, B), true);
    assert.equal(await cancelRun(db, E), false);
    assert.equal(await cancelRun(db, 'nope'), false);
    assert.deepEqual((await listRuns(db)).map((r) => [r.videoId, r.state]), [[A, 'running'], [C, 'queued'], [E, 'done'], [D, 'failed'], [B, 'cancelled']]);
    // The box says when YouTube is refusing it, so the page can say why the queue is not moving.
    assert.equal((await boxHealth(db) as { videosBlockedUntil: string | null }).videosBlockedUntil, null);
    await db.query(`update box_status set payload = payload || $1::jsonb`, [JSON.stringify({ videos_blocked: { since: '2026-12-12T10:00:00Z', next_attempt_at: '2026-12-12T10:05:00Z' } })]);
    assert.equal((await boxHealth(db) as { videosBlockedUntil: string | null }).videosBlockedUntil, '2026-12-12T10:05:00Z');
    // A stale heartbeat says nothing about progress.
    await db.query(`update box_status set received_at = now() - interval '10 minutes'`);
    assert.equal((await listRuns(db))[0].progress, null);
  });
});

test('adding from the page does what fiber videos add does', async () => {
  await withSchema('video_runs_add', async (db) => {
    assert.deepEqual(await addRun(db, 'https://youtu.be/' + A, false), { videoId: A, result: 'queued' });
    assert.deepEqual(await addRun(db, url(A), true), { videoId: A, result: 'queued' });
    assert.deepEqual((await db.query('select origin, status, images, source_id, title from videos')).rows, [{ origin: 'link', status: 'pending', images: true, source_id: 'youtube-links', title: url(A) }]);
    await db.query(`update videos set status = 'error', attempts = 3 where video_id = $1`, [A]);
    assert.deepEqual(await addRun(db, url(A), false), { videoId: A, result: 'requeued' });
    await db.query(`update videos set status = 'fetched' where video_id = $1`, [A]);
    assert.deepEqual(await addRun(db, url(A), false), { videoId: A, result: 'already_fetched' });
    await assert.rejects(addRun(db, 'https://www.youtube.com/@Bloomberg', false), /not a YouTube video URL/);
    // The same steps through the CLI's copy leave the same row.
    assert.deepEqual(await addLink(db, url(B)), { videoId: B, result: 'queued' });
    const [a, b] = (await db.query(`select origin, images, source_id, attempts from videos order by video_id`)).rows;
    assert.deepEqual({ ...a, images: false }, b);
  });
});
