import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { transaction, type Db } from '../db/pool.ts';
import { speakerEntity } from '../pipeline/speaker.ts';
import { captionSegments, titleSpeaker } from './captions.ts';
export { formatVideosReport, videosReport, type Report, type VideoReport } from './report.ts';

export type YtDlp = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string; dir: string }>;

// A bare name is looked up on PATH; a value with a path separator is resolved against cwd. Empty means unset.
export function ytdlpBinary(value: string | undefined, cwd: string): string {
  if (!value) return 'yt-dlp';
  return value.includes('/') || value.includes(sep) ? resolve(cwd, value) : value;
}

// Runs yt-dlp in a fresh temp dir (returned as `dir`, where it writes its files). Cookies come from the Netscape file
// at FIBER_YT_COOKIES, never from a browser. YouTube needs a JS runtime for its player, and node is the one installed.
export const defaultYtDlp: YtDlp = async (args) => {
  const dir = mkdtempSync(join(tmpdir(), 'fiber-ytdlp-'));
  // The child runs in the temp dir, so relative paths from the env are resolved against our own cwd first. An empty value counts as unset.
  const cookies = process.env.FIBER_YT_COOKIES ? resolve(process.cwd(), process.env.FIBER_YT_COOKIES) : null;
  const bin = ytdlpBinary(process.env.FIBER_YTDLP, process.cwd());
  const full = ['--js-runtimes', 'node', ...(cookies ? ['--cookies', cookies] : []), ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, full, { cwd: dir });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr, dir }));
  });
};

const BLOCKED = /HTTP Error 429|Sign in to confirm/;
const MAX_ATTEMPTS = 3;

// newest: list only each tab's N newest uploads, so the catalog holds what a --latest window can still reach.
export async function listVideos(db: Db, sourceId: string, channelUrl: string, ytdlp: YtDlp = defaultYtDlp, newest?: number): Promise<{ listed: number; added: number }> {
  let listed = 0;
  let added = 0;
  for (const tab of ['videos', 'streams']) {
    // approximate_date turns the tab's "3 weeks ago" into a timestamp, so fetch can skip by year before downloading;
    // fetch overwrites it with the exact one.
    const r = await ytdlp(['--flat-playlist', '--extractor-args', 'youtubetab:approximate_date', ...(newest ? ['--playlist-end', String(newest)] : []),
      '--print', '%(id)s|%(duration)s|%(timestamp)s|%(title)s', `${channelUrl.replace(/\/$/, '')}/${tab}`]);
    await rm(r.dir, { recursive: true, force: true });
    if (r.code !== 0) throw new Error(`yt-dlp list ${tab} failed: ${r.stderr.trim().split('\n').pop()}`);
    for (const line of r.stdout.split('\n')) {
      const m = /^([^|]+)\|([^|]*)\|([^|]*)\|(.*)$/.exec(line.trim());
      if (!m) continue;
      listed++;
      const duration = Number(m[2]);
      const ts = Number(m[3]);
      const res = await db.query(
        `insert into videos (video_id, source_id, title, duration_s, live_replay, published_at) values ($1, $2, $3, $4, $5, to_timestamp($6))
         on conflict (video_id) do update set published_at = coalesce(videos.published_at, excluded.published_at)
         returning (xmax = 0) as inserted`,
        [m[1], sourceId, m[4], Number.isFinite(duration) && m[2] !== '' ? Math.round(duration) : null, tab === 'streams',
          Number.isFinite(ts) && m[3] !== '' ? ts : null]);
      if (res.rows[0]?.inserted) added++;
    }
  }
  return { listed, added };
}

// The channels `fiber videos sync` lists: the Solana channel, whose captions the video path started with, and every
// YouTube channel with speech on, whose uploads the GPU box transcribes.
export async function listedChannels(db: Db): Promise<{ id: string; url: string }[]> {
  const on = (await db.query(
    `select id, substring(url from 'channel_id=([\\w-]+)') as channel from sources
     where speech and kind = 'rss' and retired_at is null and url ~ '^https://www\\.youtube\\.com/feeds/videos\\.xml\\?channel_id=' order by id`)).rows;
  return [{ id: 'solana-foundation-yt', url: 'https://www.youtube.com/@solana' },
    ...on.filter((r) => r.id !== 'solana-foundation-yt').map((r) => ({ id: r.id, url: `https://www.youtube.com/channel/${r.channel}` }))];
}

type Info = { timestamp?: number; release_timestamp?: number; upload_date?: string; subtitles?: Record<string, unknown>; automatic_captions?: Record<string, unknown> };

function publishedAt(info: Info): Date | null {
  for (const t of [info.timestamp, info.release_timestamp]) if (typeof t === 'number' && Number.isFinite(t)) return new Date(t * 1000);
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(info.upload_date ?? '');
  return d ? new Date(`${d[1]}-${d[2]}-${d[3]}T00:00:00Z`) : null;
}

const SUB_LANGS = ['en', 'en-orig', 'en-US'];

async function fetchOne(db: Db, row: { video_id: string; title: string }, r: Awaited<ReturnType<YtDlp>>, since?: Date): Promise<'fetched' | 'no_captions' | 'too_old'> {
  const id = row.video_id;
  const files = readdirSync(r.dir);
  const info: Info = JSON.parse(readFileSync(join(r.dir, `${id}.info.json`), 'utf8'));
  // The listed date is approximate ("11 months ago" can land a month late), so the exact one decides. The video keeps
  // its exact date and stays pending, which the --since filter then never picks again.
  const exact = publishedAt(info);
  if (since && exact && exact < since) {
    await db.query(`update videos set published_at = $2 where video_id = $1`, [id, exact]);
    return 'too_old';
  }
  const has = (l: string) => files.includes(`${id}.${l}.json3`);
  const english = (m?: Record<string, unknown>) => Object.keys(m ?? {}).filter((k) => /^en(-|$)/.test(k) && has(k));
  const pick = (keys: string[]) => SUB_LANGS.find((l) => keys.includes(l)) ?? keys[0];
  // Manual English track first, then auto; the info json says which map a track came from. A stub without either map
  // is judged by file name (en-orig is the auto track).
  let lang = pick(english(info.subtitles));
  let manual = lang !== undefined;
  if (!lang) lang = pick(english(info.automatic_captions));
  if (!lang && !info.subtitles && !info.automatic_captions) {
    lang = SUB_LANGS.find(has) ?? files.map((f) => new RegExp(`^${id}\\.(en[^.]*)\\.json3$`).exec(f)?.[1]).find(Boolean);
    manual = lang !== 'en-orig';
  }
  if (!lang) return 'no_captions';
  const segs = captionSegments(JSON.parse(readFileSync(join(r.dir, `${id}.${lang}.json3`), 'utf8')));
  if (segs.length === 0) return 'no_captions';
  const at = publishedAt(info);

  const sessionId = await transaction(db, async (c) => {
    const s = (await c.query(
      `insert into stream_sessions (source_id, video_id, kind, started_at, status, asr_model)
       select source_id, video_id, 'video', $2, 'stopped', $3 from videos where video_id = $1 returning id`,
      [id, at, manual ? 'youtube-captions:manual' : 'youtube-captions:auto'])).rows[0].id as string;
    // windowed = true keeps poll's legacy windowStreams from turning a video's captions into stream items.
    await c.query(
      `insert into stream_segments (session_id, seq, t0, t1, text, speaker, windowed)
       select $1, ord, t0, t1, text, null, true from unnest($2::float8[], $3::float8[], $4::text[]) with ordinality as u(t0, t1, text, ord)`,
      [s, segs.map((x) => x.t0), segs.map((x) => x.t1), segs.map((x) => x.text)]);
    await c.query(`update videos set status = 'fetched', session_id = $2, published_at = $3, error = null where video_id = $1`, [id, s, at]);
    return s;
  });

  await linkTitleSpeaker(db, id, row.title, sessionId);
  return 'fetched';
}

// The speaker a title names, as the upload's speaker_id. Shared by the captions fetch and the GPU box's video sessions.
export async function linkTitleSpeaker(db: Db, videoId: string, title: string, sessionId: string): Promise<void> {
  const who = titleSpeaker(title);
  if (!who) return;
  // The session is committed, so a failure here must not turn the video back into an error and refetch it.
  try {
    const e = await speakerEntity(db, who.name, sessionId, title);
    if (e) await db.query(`update videos set speaker_id = $2 where video_id = $1`, [videoId, e.id]);
  } catch (err) {
    console.error(`speaker link for ${videoId} failed: ${(err as Error).message}`);
  }
}

export async function fetchVideos(db: Db, opts: {
  limit: number; match?: RegExp; ids?: string[]; withSpeaker?: boolean; since?: Date; latest?: number;
  ytdlp?: YtDlp; sleep?: (ms: number) => Promise<void>; random?: () => number;
}): Promise<{ fetched: number; noCaptions: number; tooOld: number; errors: number; pruned: number; blocked: string | null }> {
  const ytdlp = opts.ytdlp ?? defaultYtDlp;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const rows = (await db.query(
    `select video_id, title, source_id, (status = 'pending' or (status = 'error' and attempts < $1)) as todo from videos v
     where ($2::text[] is null or video_id = any($2))
       and ($3::timestamptz is null or published_at >= $3)
       -- a channel with speech on is transcribed by the GPU box instead, and so is a link an operator added
       and v.origin <> 'link'
       and not exists (select 1 from sources s where s.id = v.source_id and s.speech)
     order by published_at desc nulls last, video_id`, [MAX_ATTEMPTS, opts.ids ?? null, opts.since ?? null]))
    .rows as { video_id: string; title: string; source_id: string; todo: boolean }[];
  const wanted = rows.filter((v) => (!opts.match || opts.match.test(v.title)) && (!opts.withSpeaker || titleSpeaker(v.title)));
  // --latest N: only each channel's N newest wanted uploads, whatever their state, so a pass fills the gaps in that
  // window and an older upload is never fetched. What was fetched before it slid out is kept.
  const seen = new Map<string, number>();
  const inWindow = opts.latest ? wanted.filter((v) => { const n = (seen.get(v.source_id) ?? 0) + 1; seen.set(v.source_id, n); return n <= opts.latest!; }) : wanted;
  // Not sliced to the limit: a video dropped as older than --since does not use up one of the pass's slots.
  const todo = inWindow.filter((v) => v.todo);

  const out = { fetched: 0, noCaptions: 0, tooOld: 0, errors: 0, pruned: 0, blocked: null as string | null };
  // With a window over the whole catalog (no --ids or --match narrowing it), an unfetched upload outside it never will
  // be fetched: drop its row. Fetched ones keep theirs, with their claims.
  if (opts.latest && !opts.ids && !opts.match) {
    out.pruned = (await db.query(
      `delete from videos v where session_id is null and not (video_id = any($1)) and v.origin <> 'link'
         and not exists (select 1 from sources s where s.id = v.source_id and s.speech)`, [inWindow.map((v) => v.video_id)])).rowCount ?? 0;
  }
  for (const [i, v] of todo.entries()) {
    if (out.fetched + out.noCaptions + out.errors >= opts.limit) break;
    if (i > 0) await sleep(10000 + random() * 10000);
    let dir: string | null = null;
    try {
      const r = await ytdlp([
        '--skip-download', '--ignore-no-formats-error', '--write-info-json', '--write-subs', '--write-auto-subs', '--sub-langs', 'en,en-orig,en-US',
        '--sub-format', 'json3', '-o', '%(id)s', `https://www.youtube.com/watch?v=${v.video_id}`]);
      dir = r.dir;
      const blocked = BLOCKED.exec(r.stderr);
      if (blocked) {
        out.blocked = r.stderr.trim().split('\n').find((l) => BLOCKED.test(l)) ?? blocked[0];
        await db.query(`update videos set status = 'blocked', error = $2 where video_id = $1`, [v.video_id, out.blocked]);
        return out;
      }
      if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `yt-dlp exited ${r.code}`);
      const status = await fetchOne(db, v, r, opts.since);
      if (status === 'fetched') out.fetched++;
      else if (status === 'too_old') out.tooOld++;
      else {
        out.noCaptions++;
        await db.query(`update videos set status = 'no_captions', error = null where video_id = $1`, [v.video_id]);
      }
    } catch (e) {
      out.errors++;
      await db.query(`update videos set status = 'error', attempts = attempts + 1, error = $2 where video_id = $1`, [v.video_id, String((e as Error).message ?? e).slice(0, 500)]);
    } finally {
      // Each yt-dlp run leaves its own temp dir; clear it once its files are read.
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
  return out;
}
