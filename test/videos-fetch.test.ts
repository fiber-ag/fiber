import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { windowStreams } from '../src/poll.ts';
import { buildMatcher } from '../src/triage.ts';
import { captionSegments } from '../src/videos/captions.ts';
import { fetchVideos, formatVideosReport, listVideos, videosReport, ytdlpBinary, type YtDlp } from '../src/videos/fetch.ts';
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
    assert.deepEqual(r, { fetched: 1, noCaptions: 0, tooOld: 0, errors: 0, pruned: 0, blocked: null });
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

test('fetchVideos --since skips videos published before the date and ones with no date', async () => {
  await withSchema('vf_since', async (db) => {
    await db.query(seed(['old', 'new', 'nodate']));
    await db.query(`update videos set published_at = case video_id when 'old' then '2022-12-31T23:00:00Z'::timestamptz when 'new' then '2023-01-02T00:00:00Z'::timestamptz end`);
    await fetchVideos(db, { limit: 5, since: new Date('2023-01-01T00:00:00Z'), ytdlp: stubFetch(), sleep: noSleep });
    const st = (await db.query(`select video_id, status from videos order by 1`)).rows.map((r) => `${r.video_id}:${r.status}`);
    assert.deepEqual(st, ['new:fetched', 'nodate:pending', 'old:pending']);
  });
});

test('fetchVideos --since drops a video whose approximate date passed but whose exact date is older', async () => {
  await withSchema('vf_since_exact', async (db) => {
    await db.query(seed(['late']));
    // Listed as about a month into 2024; the stub's exact upload is 2023-11-14.
    await db.query(`update videos set published_at = '2024-01-10T00:00:00Z'`);
    const r = await fetchVideos(db, { limit: 5, since: new Date('2024-01-01T00:00:00Z'), ytdlp: stubFetch(), sleep: noSleep });
    assert.deepEqual(r, { fetched: 0, noCaptions: 0, tooOld: 1, errors: 0, pruned: 0, blocked: null });
    const v = (await db.query('select status, session_id, published_at from videos')).rows[0];
    assert.deepEqual([v.status, v.session_id, v.published_at.toISOString()], ['pending', null, '2023-11-14T22:13:20.000Z']);
    assert.equal((await db.query('select count(*)::int n from stream_sessions')).rows[0].n, 0);
    assert.equal((await fetchVideos(db, { limit: 5, since: new Date('2024-01-01T00:00:00Z'), ytdlp: stubFetch(), sleep: noSleep })).tooOld, 0);
  });
});

test('fetchVideos does not count videos dropped by --since against the limit', async () => {
  await withSchema('vf_since_limit', async (db) => {
    await db.query(seed(['a1', 'a2', 'b1']));
    await db.query(`update videos set published_at = '2023-02-01T00:00:00Z'`);
    // a1 and a2 turn out to be from 2020 once fetched; b1 is from 2023-11-14.
    const ytdlp: YtDlp = async (args) => {
      const id = args[args.length - 1].split('v=')[1];
      return stubFetch({ info: { id, timestamp: id.startsWith('a') ? 1600000000 : 1700000000 } })(args);
    };
    const r = await fetchVideos(db, { limit: 1, since: new Date('2023-01-01T00:00:00Z'), ytdlp, sleep: noSleep });
    assert.deepEqual(r, { fetched: 1, noCaptions: 0, tooOld: 2, errors: 0, pruned: 0, blocked: null });
    const st = (await db.query(`select video_id, status from videos order by 1`)).rows.map((x) => `${x.video_id}:${x.status}`);
    assert.deepEqual(st, ['a1:pending', 'a2:pending', 'b1:fetched']);
  });
});

test('fetchVideos --latest fetches only the newest uploads per channel and drops the unfetched older rows', async () => {
  await withSchema('vf_latest', async (db) => {
    await db.query(seed(['newest', 'second', 'third', 'oldest']));
    await db.query(`update videos set published_at = case video_id when 'newest' then '2026-12-01T00:00:00Z'::timestamptz
      when 'second' then '2026-11-01T00:00:00Z'::timestamptz when 'third' then '2026-10-01T00:00:00Z'::timestamptz else '2026-09-01T00:00:00Z'::timestamptz end`);
    await db.query(`update videos set status = 'fetched' where video_id = 'newest'`);
    const r = await fetchVideos(db, { limit: 10, latest: 3, ytdlp: stubFetch(), sleep: noSleep });
    assert.equal(r.fetched, 2);
    const st = (await db.query(`select video_id, status from videos order by video_id`)).rows.map((x) => `${x.video_id}:${x.status}`);
    assert.deepEqual(st, ['newest:fetched', 'second:fetched', 'third:fetched']);
    assert.equal(r.pruned, 1);
  });
});

test('fetchVideos leaves link rows alone: never fetched as captions, never pruned by --latest', async () => {
  await withSchema('vf_links', async (db) => {
    await db.query(seed(['newest', 'older', 'linked']));
    await db.query(`update videos set published_at = case video_id when 'newest' then '2026-12-01T00:00:00Z'::timestamptz
      when 'older' then '2026-11-01T00:00:00Z'::timestamptz else '2026-01-01T00:00:00Z'::timestamptz end`);
    await db.query(`update videos set origin = 'link' where video_id = 'linked'`);
    const asked: string[] = [];
    const stub = stubFetch();
    const r = await fetchVideos(db, { limit: 10, latest: 1, sleep: noSleep, ytdlp: (args) => { asked.push(args[args.length - 1].split('v=')[1]); return stub(args); } });
    assert.deepEqual(asked, ['newest']);
    assert.equal(r.pruned, 1);
    const st = (await db.query(`select video_id, status from videos order by video_id`)).rows.map((x) => `${x.video_id}:${x.status}`);
    assert.deepEqual(st, ['linked:pending', 'newest:fetched']);
    // Without a window, a link row is still not a captions job.
    await fetchVideos(db, { limit: 10, sleep: noSleep, ytdlp: (args) => { asked.push(args[args.length - 1].split('v=')[1]); return stub(args); } });
    assert.deepEqual(asked, ['newest']);
  });
});

test('the legacy poll window pass turns no fetched video captions into items', async () => {
  await withSchema('vf_poll', async (db) => {
    await db.query(seed(['abc']));
    await fetchVideos(db, { limit: 1, ytdlp: stubFetch(), sleep: noSleep });
    await windowStreams(db, buildMatcher([]));
    assert.equal((await db.query('select count(*)::int n from items')).rows[0].n, 0);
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
    const seenArgs: string[][] = [];
    const ytdlp: YtDlp = async (args) => {
      const url = args[args.length - 1];
      urls.push(url);
      seenArgs.push(args);
      const tab = url.endsWith('/streams') ? 's' : 'v';
      return { code: 0, stdout: `${tab}1|120|1767225600|First | pipe title\n${tab}2|NA|NA|Second\n`, stderr: '', dir: mkdtempSync(join(tmpdir(), 'ytstub-')) };
    };
    assert.deepEqual(await listVideos(db, 'yt', 'https://www.youtube.com/@solana', ytdlp), { listed: 4, added: 4 });
    assert.deepEqual(urls, ['https://www.youtube.com/@solana/videos', 'https://www.youtube.com/@solana/streams']);
    assert.deepEqual(await listVideos(db, 'yt', 'https://www.youtube.com/@solana', ytdlp), { listed: 4, added: 0 });
    const rows = (await db.query('select video_id, title, duration_s, live_replay from videos order by video_id')).rows;
    assert.deepEqual(rows.map((r) => [r.video_id, r.live_replay, r.duration_s]), [['s1', true, 120], ['s2', true, null], ['v1', false, 120], ['v2', false, null]]);
    assert.equal(rows[0].title, 'First | pipe title');
    await listVideos(db, 'yt', 'https://www.youtube.com/@solana', ytdlp, 300);
    assert.equal(seenArgs.at(-1)?.includes('--playlist-end') && seenArgs.at(-1)?.[seenArgs.at(-1)!.indexOf('--playlist-end') + 1], '300');
    const dated = (await db.query(`select video_id from videos where published_at = '2026-01-01T00:00:00Z' order by 1`)).rows.map((r) => r.video_id);
    assert.deepEqual(dated, ['s1', 'v1']);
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

test('videosReport splits extraction and verdict cost', () => withSchema('vf_report', async (db) => {
  const VID_SESSION = '00000000-0000-0000-0000-0000000000f1';
  const LIVE_SESSION = '00000000-0000-0000-0000-0000000000f2';
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('yt', 'stream', 'https://youtube.com/@solana', 2),
      ('rss', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name) values ('p:greg', 'person', 'Greg Osuri'), ('cg:solana', 'asset', 'Solana');
    insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values
      ('${VID_SESSION}', 'yt', 'v1', '2024-09-01T10:00:00Z', 'stopped', 'youtube-captions:manual'),
      ('${LIVE_SESSION}', 'yt', 'live1', '2024-09-02T10:00:00Z', 'stopped', 'whisper');
    insert into videos (video_id, source_id, title, status, duration_s, session_id, speaker_id) values
      ('v1', 'yt', 'Keynote - Greg Osuri (Akash)', 'fetched', 7200, '${VID_SESSION}', 'p:greg'),
      ('v2', 'yt', 'Pending talk', 'pending', 1800, null, null),
      ('v3', 'yt', 'No caps talk', 'no_captions', 600, null, null),
      ('v4', 'yt', 'Blocked talk', 'blocked', 600, null, null);
    insert into episodes (id, source_id, kind, url, title, published_at, stream_session_id) values
      (10, 'yt', 'stream', 'https://youtube.com/watch?v=v1', 'Keynote - Greg Osuri (Akash)', '2024-09-01T10:00:00Z', '${VID_SESSION}'),
      (11, 'yt', 'stream', 'https://youtube.com/watch?v=live1', 'Live stream', '2024-09-02T10:00:00Z', '${LIVE_SESSION}'),
      (12, 'rss', 'article', 'https://example.com/a1', 'Article', '2024-09-03T10:00:00Z', null);
    insert into spans (id, episode_id, ord, text, char_start, char_end, t0, t1, said_at, noise) values
      (100, 10, 0, 'Solana will hit $500.', 0, 21, 0, 5, '2024-09-01T10:00:00Z', 'conversation'),
      (101, 11, 0, 'Live stream text.', 0, 17, 0, 5, '2024-09-02T10:00:00Z', 'conversation');

    -- Extraction calls on video subjects: noise (0.10) + arguments (0.50) + review (0.20) = 0.80
    -- Non-video calls (9.99 article arguments, 8.88 live noise, 7.77 live arguments, 6.66 live review) must not count.
    -- Verdict calls: 0.30 + 0.15 = 0.45, reported separately.
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id, output, usage) values
      (201, 'noise', 'v1', 'haiku', '', 'span', '100', '{}', '{"cost_usd": 0.10}'),
      (202, 'arguments', 'video-v1', 'sonnet', '', 'window', '10:0', '{}', '{"cost_usd": 0.50}'),
      (203, 'review', 'v3', 'sonnet', '', 'call', '202',
       '{"reviews":[
         {"key":"c1","grounded":true,"faithful":true,"entities":true,"target":true,"no_outlet":true,"prediction":true,"speaker":true,"kind":true,"note":""},
         {"key":"c2","grounded":true,"faithful":false,"entities":true,"target":true,"no_outlet":true,"prediction":true,"speaker":false,"kind":true,"note":"bad"}
       ]}',
       '{"cost_usd": 0.20}'),
      (204, 'arguments', 'v5', 'sonnet', '', 'episode', '12', '{}', '{"cost_usd": 9.99}'),
      (205, 'noise', 'v1', 'haiku', '', 'span', '101', '{}', '{"cost_usd": 8.88}'),
      (206, 'arguments', 'stream-v4', 'sonnet', '', 'window', '11:0', '{}', '{"cost_usd": 7.77}'),
      (207, 'review', 'v3', 'sonnet', '', 'call', '206', '{}', '{"cost_usd": 6.66}'),
      (208, 'verdict', 'v1', 'sonnet', '', 'claim', '301', '{}', '{"cost_usd": 0.30}'),
      (209, 'verdict', 'v1', 'sonnet', '', 'claim', '302', '{}', '{"cost_usd": 0.15}');

    insert into claims (id, statement, stance, certainty, prediction, target_time, first_said_at, status, call_id, kind, draft_key) values
      (301, 'SOL hits $500', null, 'likely', '{"type":"price","asset":"cg:solana","threshold":{"direction":"up","value":500,"unit":"usd"},"target_time":"2025-12-31"}', '2025-12-31', '2024-09-01T10:00:00Z', 'live', 202, 'prediction', 'c1'),
      (302, 'Solana has low fees', null, 'certain', null, null, '2024-09-01T10:00:00Z', 'live', 202, 'fact', 'c2'),
      (303, 'Solana UX is great', null, 'likely', null, null, '2024-09-01T10:00:00Z', 'live', 202, 'opinion', 'c3'),
      (304, 'Retracted claim', null, 'likely', null, null, '2024-09-01T10:00:00Z', 'retracted', 202, 'opinion', 'c4');

    -- c1 has a verified primary speaker; c2 has reported attribution only; c3 has no speaker.
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
      ('claim', '301', 'evidenced_by', 'span', '100', '{"quote":"Solana will hit $500","attribution":"primary","speaker_id":"p:greg","speaker_source":"title"}'),
      ('entity', 'p:greg', 'voices', 'claim', '301', '{}'),
      ('claim', '302', 'evidenced_by', 'span', '100', '{"quote":"Solana will hit $500","attribution":"reported","speaker_id":"p:greg","speaker_source":"title"}'),
      ('entity', 'p:greg', 'voices', 'claim', '302', '{}'),
      ('claim', '303', 'evidenced_by', 'span', '100', '{"quote":"Solana will hit $500","attribution":"primary","speaker_id":null,"speaker_source":null}'),
      -- What a merge copies onto 303 from a claim Greg spoke: it must not give 303 a known speaker.
      ('claim', '303', 'evidenced_by', 'span', '101', '{"merged_from":"999","quote":"Live stream text","attribution":"primary","speaker_id":"p:greg","speaker_source":"title"}'),
      ('entity', 'p:greg', 'voices', 'claim', '303', '{"merged_from":"999"}');

    -- Verdict spread uses the latest verdict per claim (301 overridden from unresolved -> true; 302 false).
    insert into claim_verdicts (claim_id, verdict, method, reason, checked_at) values
      (301, 'unresolved', 'agent', 'earlier', '2025-01-01T00:00:00Z'),
      (301, 'true', 'human', 'confirmed', '2025-01-02T00:00:00Z'),
      (302, 'false', 'price', 'missed', '2025-01-02T00:00:00Z');
  `);

  const r = await videosReport(db);
  assert.deepEqual(r.videosByStatus, { blocked: 1, fetched: 1, no_captions: 1, pending: 1 });
  assert.equal(r.fetchedHours, 2);
  assert.equal(r.claims, 3);
  assert.deepEqual(r.claimsByKind, { fact: 1, opinion: 1, prediction: 1 });
  assert.deepEqual(r.claimsPerHourByKind, { fact: 0.5, opinion: 0.5, prediction: 0.5 });
  assert.equal(r.reviewedClaims, 2);
  assert.equal(r.reviewPassRate, 0.5);
  assert.equal(r.reviewPassByCriterion.grounded, 1);
  assert.equal(r.reviewPassByCriterion.faithful, 0.5);
  assert.equal(r.reviewPassByCriterion.speaker, 0.5);
  assert.equal(r.reviewPassByCriterion.kind, 1);
  assert.equal(r.knownSpeakerClaims, 1);
  assert.ok(Math.abs((r.knownSpeakerShare ?? 0) - 1 / 3) < 1e-9);
  assert.ok(Math.abs(r.extractionCostUsd - 0.80) < 1e-9, `expected 0.80, got ${r.extractionCostUsd}`);
  assert.deepEqual(r.extractionCostByStep, { noise: 0.1, arguments: 0.5, review: 0.2 });
  assert.ok(Math.abs((r.extractionCostPerHour ?? 0) - 0.40) < 1e-9, `expected 0.40/h, got ${r.extractionCostPerHour}`);
  assert.ok(Math.abs(r.verdictCostUsd - 0.45) < 1e-9, `expected 0.45, got ${r.verdictCostUsd}`);
  assert.deepEqual(r.verdicts, { true: 1, false: 1, unresolved: 0 });

  const text = formatVideosReport(r);
  assert.match(text, /hours fetched: 2\.00 h/);
  assert.match(text, /extraction cost: \$0\.8000 \(\$0\.4000\/h\)/);
  assert.match(text, /verdict cost: \$0\.4500/);
  assert.match(text, /verdicts: true 1, false 1, unresolved 0/);
}));

test('videosReport handles an empty database cleanly', () => withSchema('vf_report_empty', async (db) => {
  const r = await videosReport(db);
  assert.deepEqual(r.videosByStatus, {});
  assert.equal(r.fetchedHours, 0);
  assert.equal(r.claims, 0);
  assert.equal(r.extractionCostUsd, 0);
  assert.equal(r.extractionCostPerHour, null);
  assert.equal(r.verdictCostUsd, 0);
  assert.deepEqual(r.verdicts, { true: 0, false: 0, unresolved: 0 });
  assert.match(formatVideosReport(r), /hours fetched: 0\.00 h/);
}));

test('sync lists the Solana channel and every YouTube channel with speech on, and captions skip those channels', async () => {
  await withSchema('vf_speech', async (db) => {
    const { listedChannels } = await import('../src/videos/fetch.ts');
    await db.query(`insert into sources (id, kind, url, tier, speech) values
      ('solana-foundation-yt', 'rss', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCsol', 2, true),
      ('jupiter-yt', 'rss', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCcCw30eydG_4EqOeHtadaWg', 2, true),
      ('bankless-yt', 'rss', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCoff', 2, false),
      ('live', 'stream', 'https://www.youtube.com/@x/live', 2, true)`);
    assert.deepEqual(await listedChannels(db), [
      { id: 'solana-foundation-yt', url: 'https://www.youtube.com/@solana' },
      { id: 'jupiter-yt', url: 'https://www.youtube.com/channel/UCcCw30eydG_4EqOeHtadaWg' },
    ]);
    await db.query(seed(['capt']));
    await db.query(`insert into videos (video_id, source_id, title) values ('gpu', 'jupiter-yt', 'Talk - Greg Osuri (Akash)')`);
    assert.deepEqual(await fetchVideos(db, { limit: 5, ytdlp: stubFetch(), sleep: noSleep }), { fetched: 1, noCaptions: 0, tooOld: 0, errors: 0, pruned: 0, blocked: null });
    assert.deepEqual((await db.query('select video_id, status from videos order by video_id')).rows,
      [{ video_id: 'capt', status: 'fetched' }, { video_id: 'gpu', status: 'pending' }]);
    assert.deepEqual((await db.query('select kind from stream_sessions')).rows, [{ kind: 'video' }]);
  });
});

test('sync leaves out a retired YouTube channel', () => withSchema('vf_retired', async (db) => {
  const { listedChannels } = await import('../src/videos/fetch.ts');
  await db.query(`insert into sources (id, kind, url, tier, speech, retired_at) values
    ('live-yt', 'rss', 'https://www.youtube.com/feeds/videos.xml?channel_id=UClive', 2, true, null),
    ('dead-yt', 'rss', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCdead', 2, true, now())`);
  assert.deepEqual((await listedChannels(db)).map((c) => c.id), ['solana-foundation-yt', 'live-yt']);
}));
