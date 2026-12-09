import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captionSegments } from '../src/videos/captions.ts';
import { fetchVideos, listVideos, ytdlpBinary, type YtDlp } from '../src/videos/fetch.ts';
import { withSchema } from './schema.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/captions/auto.json3', import.meta.url), 'utf8'));
const noSleep = async () => {};
const seed = (ids: string[], title = 'Talk - Greg Osuri (Akash)') => `
  insert into sources (id, kind, url, tier) values ('yt', 'rss', 'https://example.com/yt', 2) on conflict do nothing;
  insert into videos (video_id, source_id, title) values ${ids.map((i) => `('${i}', 'yt', '${title}')`).join(',')};`;

// A yt-dlp stub that writes an info json (and optionally a caption file) for the video id in the watch url.
const dirs: string[] = [];
const stubFetch = (opts: { caps?: string | null; info?: object } = {}): YtDlp => async (args) => {
  const dir = mkdtempSync(join(tmpdir(), 'ytstub-'));
  dirs.push(dir);
  const id = args[args.length - 1].split('v=')[1];
  writeFileSync(join(dir, `${id}.info.json`), JSON.stringify(opts.info ?? { id, timestamp: 1700000000, title: 'Talk - Greg Osuri (Akash)' }));
  if (opts.caps !== null) writeFileSync(join(dir, `${id}${opts.caps ?? '.en.json3'}`), JSON.stringify(fixture));
  return { code: 0, stdout: '', stderr: '', dir };
};

test('fetchVideos stores one session per video and is idempotent', async () => {
  await withSchema('vf_one', async (db) => {
    await db.query(seed(['abc']));
    const r = await fetchVideos(db, { limit: 5, ytdlp: stubFetch(), sleep: noSleep });
    assert.deepEqual(r, { fetched: 1, noCaptions: 0, errors: 0, blocked: null });
    const s = (await db.query('select id, started_at, asr_model, status, video_id from stream_sessions')).rows;
    assert.equal(s.length, 1);
    assert.equal(s[0].started_at.toISOString(), '2023-11-14T22:13:20.000Z');
    assert.equal(s[0].asr_model, 'youtube-captions:manual');
    assert.equal(s[0].status, 'stopped');
    assert.equal(s[0].video_id, 'abc');
    const segs = (await db.query('select seq, speaker from stream_segments where session_id = $1 order by seq', [s[0].id])).rows;
    assert.equal(segs.length, captionSegments(fixture).length);
    assert.deepEqual([segs[0].seq, segs[0].speaker], ['1', null]);
    const v = (await db.query('select * from videos')).rows[0];
    assert.equal(v.status, 'fetched');
    assert.equal(v.speaker_id, 'p:greg-osuri');
    assert.equal(v.session_id, s[0].id);
    assert.equal(v.published_at.toISOString(), '2023-11-14T22:13:20.000Z');
    const again = await fetchVideos(db, { limit: 5, ytdlp: stubFetch(), sleep: noSleep });
    assert.equal(again.fetched, 0);
    assert.equal(existsSync(dirs[0]), false);
    assert.equal((await db.query('select count(*)::int n from stream_sessions')).rows[0].n, 1);
  });
});

test('fetchVideos uses the auto captions when no manual file exists, and the upload date as a fallback', async () => {
  await withSchema('vf_auto', async (db) => {
    await db.query(seed(['abc']));
    await fetchVideos(db, { limit: 1, ytdlp: stubFetch({ caps: '.en-orig.json3', info: { id: 'abc', upload_date: '20231114' } }), sleep: noSleep });
    const s = (await db.query('select started_at, asr_model from stream_sessions')).rows[0];
    assert.equal(s.asr_model, 'youtube-captions:auto');
    assert.equal(s.started_at.toISOString(), '2023-11-14T00:00:00.000Z');
  });
});

test('fetchVideos prefers a manual en-US track over an auto en track', async () => {
  await withSchema('vf_manual', async (db) => {
    await db.query(seed(['abc']));
    const ytdlp: YtDlp = async (args) => {
      const dir = mkdtempSync(join(tmpdir(), 'ytstub-'));
      const id = args[args.length - 1].split('v=')[1];
      writeFileSync(join(dir, `${id}.info.json`), JSON.stringify({ id, timestamp: 1700000000, subtitles: { 'en-US': [{}] }, automatic_captions: { en: [{}] } }));
      writeFileSync(join(dir, `${id}.en-US.json3`), JSON.stringify(fixture));
      writeFileSync(join(dir, `${id}.en.json3`), JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: 'AUTO ONLY words here.' }] }] }));
      return { code: 0, stdout: '', stderr: '', dir };
    };
    await fetchVideos(db, { limit: 1, ytdlp, sleep: noSleep });
    const s = (await db.query('select id, asr_model from stream_sessions')).rows[0];
    assert.equal(s.asr_model, 'youtube-captions:manual');
    const n = (await db.query(`select count(*)::int n from stream_segments where session_id = $1 and text like '%AUTO ONLY%'`, [s.id])).rows[0].n;
    assert.equal(n, 0);
  });
});

test('fetchVideos labels an auto-only track as auto', async () => {
  await withSchema('vf_autoonly', async (db) => {
    await db.query(seed(['abc']));
    await fetchVideos(db, { limit: 1, ytdlp: stubFetch({ caps: '.en.json3', info: { id: 'abc', timestamp: 1700000000, subtitles: { fr: [{}] }, automatic_captions: { en: [{}] } } }), sleep: noSleep });
    assert.equal((await db.query('select asr_model from stream_sessions')).rows[0].asr_model, 'youtube-captions:auto');
  });
});

test('fetchVideos stops at a bot check', async () => {
  await withSchema('vf_block', async (db) => {
    await db.query(seed(['a1', 'a2']));
    const ytdlp: YtDlp = async () => ({ code: 1, stdout: '', stderr: "ERROR: Sign in to confirm you're not a bot", dir: mkdtempSync(join(tmpdir(), 'ytstub-')) });
    const r = await fetchVideos(db, { limit: 5, ytdlp, sleep: noSleep });
    assert.match(r.blocked ?? '', /Sign in/);
    assert.deepEqual((await db.query('select video_id, status from videos order by video_id')).rows.map((x) => x.status), ['blocked', 'pending']);
  });
});

test('fetchVideos marks videos without English captions', async () => {
  await withSchema('vf_nocap', async (db) => {
    await db.query(seed(['abc']));
    const r = await fetchVideos(db, { limit: 1, ytdlp: stubFetch({ caps: null }), sleep: noSleep });
    assert.equal(r.noCaptions, 1);
    assert.equal((await db.query('select error from videos')).rows[0].error, null);
    assert.equal((await db.query('select status from videos')).rows[0].status, 'no_captions');
  });
});

test('fetchVideos retries errors up to 3 attempts', async () => {
  await withSchema('vf_err', async (db) => {
    await db.query(seed(['abc']));
    const ytdlp: YtDlp = async () => ({ code: 1, stdout: '', stderr: 'ERROR: boom', dir: mkdtempSync(join(tmpdir(), 'ytstub-')) });
    for (let i = 0; i < 4; i++) await fetchVideos(db, { limit: 1, ytdlp, sleep: noSleep });
    const v = (await db.query('select status, attempts, error from videos')).rows[0];
    assert.deepEqual([v.status, v.attempts], ['error', 3]);
    assert.match(v.error, /boom/);
  });
});

test('fetchVideos honours match, ids and withSpeaker', async () => {
  await withSchema('vf_filter', async (db) => {
    await db.query(`
      insert into sources (id, kind, url, tier) values ('yt', 'rss', 'https://example.com/yt', 2);
      insert into videos (video_id, source_id, title) values
        ('p1', 'yt', 'Breakpoint Panel'), ('s1', 'yt', 'Talk - Greg Osuri (Akash)'), ('s2', 'yt', 'Keynote - Anatoly Yakovenko (Solana Labs)');`);
    const seen: string[] = [];
    const rec: YtDlp = async (args) => { seen.push(args[args.length - 1].split('v=')[1]); return stubFetch({ caps: null })(args); };
    await fetchVideos(db, { limit: 1, withSpeaker: true, ytdlp: rec, sleep: noSleep });
    assert.deepEqual(seen, ['s1']);
    await fetchVideos(db, { limit: 5, match: /panel/i, ytdlp: rec, sleep: noSleep });
    assert.deepEqual(seen, ['s1', 'p1']);
    await fetchVideos(db, { limit: 5, ids: ['s2'], ytdlp: rec, sleep: noSleep });
    assert.deepEqual(seen, ['s1', 'p1', 's2']);
  });
});

test('pacing sleeps 10 to 20 s between videos', async () => {
  await withSchema('vf_pace', async (db) => {
    await db.query(seed(['a1', 'a2']));
    const calls: number[] = [];
    await fetchVideos(db, { limit: 2, ytdlp: stubFetch({ caps: null }), sleep: async (ms) => { calls.push(ms); }, random: () => 0.5 });
    assert.deepEqual(calls, [15000]);
  });
});

test('listVideos upserts both tabs', async () => {
  await withSchema('vf_list', async (db) => {
    await db.query(`insert into sources (id, kind, url, tier) values ('yt', 'rss', 'https://example.com/yt', 2)`);
    const urls: string[] = [];
    const ytdlp: YtDlp = async (args) => {
      const url = args[args.length - 1];
      urls.push(url);
      const tab = url.endsWith('/streams') ? 's' : 'v';
      return { code: 0, stdout: `${tab}1|120|First | pipe title\n${tab}2|NA|Second\n`, stderr: '', dir: mkdtempSync(join(tmpdir(), 'ytstub-')) };
    };
    assert.deepEqual(await listVideos(db, 'yt', 'https://www.youtube.com/@solana', ytdlp), { listed: 4, added: 4 });
    assert.deepEqual(urls, ['https://www.youtube.com/@solana/videos', 'https://www.youtube.com/@solana/streams']);
    assert.deepEqual(await listVideos(db, 'yt', 'https://www.youtube.com/@solana', ytdlp), { listed: 4, added: 0 });
    const rows = (await db.query('select video_id, title, duration_s, live_replay from videos order by video_id')).rows;
    assert.deepEqual(rows.map((r) => [r.video_id, r.live_replay, r.duration_s]), [['s1', true, 120], ['s2', true, null], ['v1', false, 120], ['v2', false, null]]);
    assert.equal(rows[0].title, 'First | pipe title');
  });
});

test('ytdlpBinary keeps bare names for PATH lookup and resolves relative paths', () => {
  assert.equal(ytdlpBinary(undefined, '/work'), 'yt-dlp');
  assert.equal(ytdlpBinary('', '/work'), 'yt-dlp');
  assert.equal(ytdlpBinary('yt-dlp', '/work'), 'yt-dlp');
  assert.equal(ytdlpBinary('bin/yt-dlp', '/work'), '/work/bin/yt-dlp');
  assert.equal(ytdlpBinary('./yt-dlp', '/work'), '/work/yt-dlp');
  assert.equal(ytdlpBinary('/opt/yt-dlp', '/work'), '/opt/yt-dlp');
});
