import { createHash } from 'node:crypto';
import type pg from 'pg';
import { transaction, type Db } from './db/pool.ts';
import { fetchNews, ingestTreasury } from './coingecko.ts';
import { loadAliases } from './registry.ts';
import { fetchImages } from './images.ts';
import { fetchFeed, HttpError, itemId, type FeedItem } from './rss.ts';
import { buildMatcher, withPublisher, type Matcher } from './triage.ts';
import { growCrowd, markDormant } from './x/crowd.ts';
import { cachedKaitoLists } from './x/kaito.ts';
import { pollX } from './x/read.ts';
import { searchTopicsOnce } from './x/topic-search.ts';
import { checkApifyUsage } from './x/usage.ts';

export async function insertItem(
  client: pg.PoolClient,
  sourceId: string,
  id: string,
  item: FeedItem,
  match: Matcher,
  sessionId: string | null = null,
  authorId: string | null = null,
  xHandle: string | null = null,
  likes: number | null = null,
  xMeta: Record<string, unknown> | null = null,
) {
  // An authored post's title is the author label ("Name on X"); triage inspects the body alone.
  const mentions = match(authorId || xHandle ? item.body : `${item.title}\n${item.body}`);
  const res = await client.query(
    `insert into items (id, source_id, url, title, body, published_at, triage, stream_session_id, author_id, x_handle, likes, x_meta)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (id) do nothing`,
    [id, sourceId, item.url, item.title, item.body, item.published_at, mentions.length ? 'in' : 'out', sessionId, authorId, xHandle, likes, xMeta ? JSON.stringify(xMeta) : null],
  );
  if (res.rowCount) {
    await client.query(
      `insert into item_mentions (item_id, entity_id, alias)
       select $1, * from unnest($2::text[], $3::text[])`,
      [id, mentions.map((m) => m.entity_id), mentions.map((m) => m.alias)],
    );
  }
  return { inserted: res.rowCount === 1, triagedIn: res.rowCount === 1 && mentions.length > 0 };
}

export async function ingest(db: Db, sourceId: string, items: FeedItem[], match: Matcher) {
  let inserted = 0;
  let triagedIn = 0;
  for (const item of items) {
    const r = await transaction(db, (client) => insertItem(client, sourceId, itemId(item.url), item, match));
    if (r.inserted) inserted++;
    if (r.triagedIn) triagedIn++;
  }
  return { fetched: items.length, inserted, triagedIn };
}

export type Segment = { id: string; t0: number; t1: number; text: string; speaker: string | null };
export type Window = { t0: number; t1: number; segments: Segment[] };

// A window closes only once the stream clock has passed its end, so a window is never cut while its
// segments are still arriving. A finished session flushes whatever is left.
export const WINDOW_S = 90;

export function closedWindows(pending: Segment[], clock: number, final: boolean, spanS = WINDOW_S): Window[] {
  const windows: Window[] = [];
  for (let i = 0; i < pending.length; ) {
    const end = pending[i].t0 + spanS;
    if (!final && clock < end) break;
    let j = i;
    while (j < pending.length && pending[j].t0 < end) j++;
    const segments = pending.slice(i, j);
    windows.push({ t0: segments[0].t0, t1: segments.at(-1)!.t1, segments });
    i = j;
  }
  return windows;
}

type Session = { id: string; source_id: string; video_id: string; started_at: Date; final: boolean; clock: number };

const hhmm = (d: Date) => d.toISOString().slice(11, 16);
const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// One line per speaker turn, timed from the window start: `[01:05 S2] text`. Without diarization every
// segment has a null speaker, so the window is one `[00:00] text` line.
export function turnLines(w: Window): string {
  const lines: string[] = [];
  w.segments.forEach((g, i) => {
    if (i > 0 && g.speaker === w.segments[i - 1].speaker) lines[lines.length - 1] += ` ${g.text}`;
    else lines.push(`[${mmss(g.t0 - w.t0)}${g.speaker ? ` ${g.speaker}` : ''}] ${g.text}`);
  });
  return lines.join('\n');
}

export function windowItem(s: Omit<Session, 'final' | 'clock'>, w: Window): { id: string; item: FeedItem } {
  const wall = (t: number) => new Date(s.started_at.getTime() + t * 1000);
  const name = s.source_id.split('-').map((p) => p[0].toUpperCase() + p.slice(1)).join(' ');
  return {
    // Keyed by session: stream time restarts at 0 for each session of the same 24/7 video.
    id: createHash('sha256').update(`${s.id}:${Math.floor(w.t0)}`).digest('hex'),
    item: {
      url: `https://www.youtube.com/watch?v=${s.video_id}&t=${Math.floor(w.t0)}`,
      title: `${name} ${hhmm(wall(w.t0))}-${hhmm(wall(w.t1))} UTC`,
      body: turnLines(w),
      published_at: wall(w.t0),
    },
  };
}

// Span of a new stream window in seconds. Window ids include t0, so changing it never collides with old windows.
export function windowSpan(env: NodeJS.ProcessEnv = process.env): number {
  const s = Number(env.FIBER_WINDOW_S ?? WINDOW_S);
  if (!Number.isFinite(s) || s < 30) throw new Error(`FIBER_WINDOW_S must be a number of seconds >= 30, got ${env.FIBER_WINDOW_S}`);
  return s;
}

export async function windowStreams(db: Db, match: Matcher, spanS = windowSpan()) {
  const sessions: Session[] = (await db.query(
    `select s.id, s.source_id, s.video_id, s.started_at, s.status in ('stopped', 'error') as final,
            (select max(t1) from stream_segments g where g.session_id = s.id) as clock
     from stream_sessions s
     where s.started_at is not null
       and exists (select 1 from stream_segments g where g.session_id = s.id and not g.windowed)`,
  )).rows;
  for (const s of sessions) {
    const pending: Segment[] = (await db.query(
      'select id, t0, t1, text, speaker from stream_segments where session_id = $1 and not windowed order by t0, seq, id',
      [s.id],
    )).rows;
    let inserted = 0;
    let triagedIn = 0;
    for (const w of closedWindows(pending, s.clock, s.final, spanS)) {
      const { id, item } = windowItem(s, w);
      const r = await transaction(db, async (client) => {
        const r = await insertItem(client, s.source_id, id, item, match, s.id);
        await client.query('update stream_segments set windowed = true where id = any($1)', [w.segments.map((g) => g.id)]);
        return r;
      });
      if (r.inserted) inserted++;
      if (r.triagedIn) triagedIn++;
    }
    console.log(`${s.source_id}: ${pending.length} pending segments, new ${inserted} (${triagedIn} in, ${inserted - triagedIn} out)`);
  }
}

const FETCHERS: Record<string, (url: string) => Promise<FeedItem[]>> = { rss: fetchFeed, coingecko: fetchNews };

// Each fetch outcome is kept on the source row so the web status page can show when a feed last answered.
export async function markPolled(db: Db, sourceId: string, error: string | null) {
  await db.query('update sources set polled_at = now(), poll_error = $2 where id = $1', [sourceId, error])
    .catch((err) => console.log(`${sourceId}: could not record the poll: ${(err as Error).message}`));
}

const MAX_BACKOFF_MS = 3_600_000;
const MAX_RETRY_AFTER_MS = 86_400_000;

/** An HTTP-date (RFC 9110 5.6.7: IMF-fixdate, RFC 850 or asctime) as epoch ms, else NaN. */
function httpDate(v: string, now: number): number {
  let m = v.match(/^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/)?.slice(1);
  const rfc850 = v.match(/^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/);
  if (rfc850) {
    // A two-digit year more than 50 years ahead is in the past century.
    const year = 2000 + Number(rfc850[4]);
    m = [rfc850[1].slice(0, 3), rfc850[2], rfc850[3], String(year > new Date(now).getUTCFullYear() + 50 ? year - 100 : year), rfc850[5]];
  }
  const asc = v.match(/^(\w{3}) (\w{3}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/);
  if (asc) m = [asc[1], asc[3].trim().padStart(2, '0'), asc[2], asc[5], asc[4]];
  if (!m) return NaN;
  const imf = `${m[0]}, ${m[1]} ${m[2]} ${m[3]} ${m[4]} GMT`;
  const t = Date.parse(imf);
  // The round trip rejects out-of-range fields and a weekday that does not match the date.
  return Number.isFinite(t) && new Date(t).toUTCString() === imf ? t : NaN;
}

/**
 * When a source answering 429 may be asked again: what a valid Retry-After says (delay-seconds or an HTTP-date, RFC 9110
 * 10.2.3), at most a day; otherwise 1, 2, 4... minutes, at most an hour.
 */
export function backoffUntil(now: number, fails: number, retryAfter: string | null): number {
  const at = retryAfter === null ? NaN : /^\d+$/.test(retryAfter) ? now + Math.min(Number(retryAfter) * 1000, MAX_RETRY_AFTER_MS) : httpDate(retryAfter, now);
  if (Number.isFinite(at)) return now + Math.min(Math.max(at - now, 0), MAX_RETRY_AFTER_MS);
  return now + Math.min(60_000 * 2 ** (fails - 1), MAX_BACKOFF_MS);
}

// Per process: a restart polls every source once, which costs one more 429 at most.
const backoff = new Map<string, { until: number; fails: number }>();

const TREASURY_EVERY_MS = 3_600_000;
let treasuryAt = 0;

async function pollTreasury(db: Db) {
  if (Date.now() - treasuryAt < TREASURY_EVERY_MS) return;
  treasuryAt = Date.now();
  const sources: { id: string; url: string }[] = (await db.query(`select id, url from sources where kind = 'treasury' and retired_at is null`)).rows;
  for (const s of sources) {
    try {
      const r = await ingestTreasury(db, s.id, s.url);
      console.log(`${s.id}: ${r.companies} companies, ${r.fetched} recent transactions, new ${r.inserted}`);
      if (r.failed.length) console.log(`${s.id}: failed ${r.failed.length}: ${r.failed.join(', ')}`);
      await markPolled(db, s.id, r.failed.length ? `${r.failed.length} companies failed` : null);
    } catch (err) {
      console.log(`${s.id}: failed: ${(err as Error).message}`);
      await markPolled(db, s.id, (err as Error).message);
    }
  }
}

const DEFAULT_X_EVERY_MS = 3_600_000;
const DEFAULT_X_VIP_EVERY_MS = 900_000;
let xAt = 0;
let xVipAt = 0;
let xInFlight: Promise<void> | null = null;

function parseEveryMs(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  const parsed = trimmed ? Number(trimmed) : fallback;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function startPollX(db: Db, now: () => number, env: NodeJS.ProcessEnv = process.env): Promise<void> | null {
  if (!env.APIFY_TOKEN?.trim() || xInFlight) return null;
  const everyMs = parseEveryMs(env.FIBER_X_EVERY_MS, DEFAULT_X_EVERY_MS);
  const vipEveryMs = parseEveryMs(env.FIBER_X_VIP_EVERY_MS, DEFAULT_X_VIP_EVERY_MS);
  const current = now();
  const runFull = current - xAt >= everyMs;
  const runVip = !runFull && current - xVipAt >= vipEveryMs;
  if (!runFull && !runVip) return null;
  if (runFull) {
    xAt = current;
    xVipAt = current;
  } else {
    xVipAt = current;
  }
  const task = (async () => {
    if (!runFull) {
      try {
        const r = await pollX(db, { now, env, tier: 'vip' });
        console.log(`x vip: ${r.runs} runs, stored ${r.stored}, dropped ${r.dropped}${r.capped ? ' (cap reached)' : ''}`);
      } catch (err) {
        console.log(`x vip: failed: ${(err as Error).message}`);
      }
      return;
    }
    try {
      const r = await pollX(db, { now, env, tier: 'all' });
      console.log(`x: ${r.runs} runs, stored ${r.stored}, dropped ${r.dropped}${r.capped ? ' (cap reached)' : ''}`);
    } catch (err) {
      console.log(`x: failed: ${(err as Error).message}`);
    }
    try {
      const t = await searchTopicsOnce(db, { now, env });
      if (t.topics > 0 || t.capped) {
        console.log(`x topics: ${t.topics} topics, stored ${t.stored}, dropped ${t.dropped}${t.capped ? ' (cap reached)' : ''}`);
      }
    } catch (err) {
      console.log(`x topics: failed: ${(err as Error).message}`);
    }
    try {
      const g = await growCrowd(db, { now, env, loadKaito: () => cachedKaitoLists(now()) });
      if (g.added.length > 0 || g.skipped > 0) {
        console.log(`x crowd: added ${g.added.length}, skipped ${g.skipped}`);
      }
    } catch (err) {
      console.log(`x crowd: failed: ${(err as Error).message}`);
    }
    try {
      const dormant = await markDormant(db, now());
      if (dormant > 0) {
        console.log(`x crowd: marked ${dormant} dormant`);
      }
    } catch (err) {
      console.log(`x crowd dormant: failed: ${(err as Error).message}`);
    }
    try {
      const usage = await checkApifyUsage(db, { now, env });
      if (usage && !usage.warning) {
        console.log(`x usage: actual $${usage.actual.toFixed(4)} vs estimated $${usage.estimated.toFixed(4)}`);
      }
    } catch (err) {
      console.log(`x usage: failed: ${(err as Error).message}`);
    }
  })().finally(() => {
    if (xInFlight === task) xInFlight = null;
  });
  xInFlight = task;
  return task;
}

export async function pollOnce(db: Db, now: () => number = Date.now, opts?: { awaitX?: boolean }) {
  const match = buildMatcher(await loadAliases(db));
  const sources: { id: string; kind: string; url: string; about: string | null }[] = (
    await db.query('select id, kind, url, about from sources where kind = any($1) and retired_at is null order by id', [Object.keys(FETCHERS)])
  ).rows;
  if (sources.length === 0) console.log('no sources: run `fiber seed` first');
  await Promise.all(
    sources.map(async (s) => {
      const b = backoff.get(s.id);
      if (b && now() < b.until) return;
      try {
        const r = await ingest(db, s.id, await FETCHERS[s.kind](s.url), s.about ? withPublisher(match, s.about, s.id) : match);
        console.log(`${s.id}: fetched ${r.fetched}, new ${r.inserted} (${r.triagedIn} in, ${r.inserted - r.triagedIn} out)`);
        backoff.delete(s.id);
        await markPolled(db, s.id, null);
      } catch (err) {
        let wait = '';
        if (err instanceof HttpError && err.status === 429) {
          const fails = (b?.fails ?? 0) + 1;
          const until = backoffUntil(now(), fails, err.retryAfter);
          backoff.set(s.id, { until, fails });
          wait = `; next try ${new Date(until).toISOString()}`;
        }
        console.log(`${s.id}: failed: ${(err as Error).message}${wait}`);
        await markPolled(db, s.id, (err as Error).message);
      }
    }),
  );
  await pollTreasury(db);
  const xTask = startPollX(db, now);
  if (opts?.awaitX && (xTask ?? xInFlight)) await (xTask ?? xInFlight);
  try {
    await windowStreams(db, match);
  } catch (err) {
    console.log(`streams: failed: ${(err as Error).message}`);
  }
}

export async function pollForever(db: Db, everyMs = 60_000) {
  for (;;) {
    console.log(`poll ${new Date().toISOString()}`);
    await pollOnce(db);
    // Pictures for articles the extractor has since turned into claims; a failure here never stops polling.
    await fetchImages(db, 40).catch((err) => console.error('images failed', err));
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
