import type { Db } from './db/pool.ts';
import { MIN_ARTICLE_CHARS } from './pipeline/episodes.ts';
import { cleanText, decodeEntities } from './rss.ts';

const USER_AGENT = 'Mozilla/5.0 (compatible; fiber-news-research)';
/** A page's head holds its meta tags; reading further only costs time. */
const HEAD_BYTES = 300_000;
/** Article pages rarely run past this; the cap bounds memory on pathological pages. */
const PAGE_BYTES = 2_000_000;
/** Site-wide fallbacks rather than a picture of the story. */
const GENERIC = /logo|favicon|placeholder|default[-_]?(og|share|image)|og[-_]default/i;

/** The story picture a page declares (og:image, else twitter:image), absolute, or null for none or a site logo. */
export function ogImage(html: string, pageUrl: string): string | null {
  for (const key of ['og:image', 'og:image:url', 'twitter:image', 'twitter:image:src']) {
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
      const name = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
      const content = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i)?.[1];
      if (name !== key || !content) continue;
      try {
        const url = new URL(decodeEntities(content.trim()), pageUrl);
        if (url.protocol === 'https:' && !GENERIC.test(url.pathname)) return url.toString();
      } catch {}
    }
  }
  return null;
}

/** `html` without inline XBRL headers and `display:none` elements (nested same-name tags counted): metadata no reader sees. */
function stripHidden(html: string): string {
  let out = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<ix:header\b[\s\S]*?<\/ix:header\s*>/gi, ' ');
  const open = /<([a-z][\w:-]*)\b[^>]*\sstyle\s*=\s*["'][^"']*display\s*:\s*none[^>]*>/i;
  for (let m = out.match(open); m; m = out.match(open)) {
    const tag = new RegExp(`<(/?)${m[1]}\\b[^>]*>`, 'gi');
    tag.lastIndex = m.index! + m[0].length;
    let depth = 1;
    let end = m.index! + m[0].length; // void or unclosed: drop only the tag
    for (let t = tag.exec(out); t; t = tag.exec(out)) {
      depth += t[1] ? -1 : 1;
      if (!depth) { end = t.index + t[0].length; break; }
    }
    out = out.slice(0, m.index) + ' ' + out.slice(end);
  }
  return out;
}

/** Paragraph text shorter than this is navigation, captions or bylines rather than the story. */
const MIN_PARAGRAPH = 60;

/**
 * The story's paragraphs, in order: the <p> text inside <article> when the page marks one up, else every <p>, else, for
 * an SEC filing (`filing`), every innermost <div>: inline XBRL filings have no <p>, while on a publisher page <div>-only
 * text is paywall and signup boilerplate. Scripts, styles and markup are stripped; short fragments (menus, captions,
 * bylines) are dropped.
 */
export function articleParagraphs(html: string, filing = false): string[] {
  const shown = filing ? stripHidden(html) : html;
  const body = shown.replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  const scope = body.match(/<article\b[\s\S]*<\/article>/i)?.[0] ?? body;
  const blocks = (re: RegExp) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const m of scope.matchAll(re)) {
      const text = cleanText(m[1]);
      if (text.length < MIN_PARAGRAPH || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
    return out;
  };
  const paragraphs = blocks(/<p\b[^>]*>([\s\S]*?)<\/p>/gi);
  return paragraphs.length || !filing ? paragraphs : blocks(/<div\b[^>]*>((?:(?!<\/?div\b)[\s\S])*)<\/div>/gi);
}

type Outcome = 'found' | 'none' | 'retry';

// `limited`: the host answered 429, so the rest of its articles wait for the next pass.
export type Page = { outcome: Outcome; image: string | null; text: string | null; limited?: boolean };

const SEC_INDEX = /^https:\/\/www\.sec\.gov\/Archives\/.*-index\.html?$/;

/** The primary document of an EDGAR filing index (its Seq 1 row), or null. The inline XBRL viewer wrapper is dropped. */
export function filingDocUrl(html: string, indexUrl: string): string | null {
  const row = html.match(/<tr\b[^>]*>\s*<td[^>]*>\s*1\s*<\/td>((?:(?!<\/?tr\b)[\s\S])*)/i)?.[1];
  const href = row?.match(/href="(?:\/ix\?doc=)?([^"]+)"/i)?.[1];
  return href ? new URL(href, indexUrl).toString() : null;
}

async function lookUp(url: string): Promise<Page> {
  try {
    const get = (u: string) => fetch(u, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(10_000), redirect: 'follow' });
    let res = await get(url);
    let filing = false;
    // An 8-K feed links the filing index, whose text is a table of file names; the filing itself is its primary document.
    if (res.ok && SEC_INDEX.test(url)) {
      const doc = filingDocUrl(await res.text(), url);
      if (!doc) return { outcome: 'none', image: null, text: null };
      res = await get(doc);
      filing = true;
    }
    // Rate limits and outages are temporary; paywalls and missing pages are not.
    if (res.status === 429) return { outcome: 'retry', image: null, text: null, limited: true };
    if (res.status >= 500) return { outcome: 'retry', image: null, text: null };
    if (!res.ok) return { outcome: 'none', image: null, text: null };
    const html = (await res.text()).slice(0, PAGE_BYTES);
    const image = ogImage(html.slice(0, HEAD_BYTES), res.url || url);
    const paragraphs = articleParagraphs(html, filing);
    return { outcome: image ? 'found' : 'none', image, text: paragraphs.length ? paragraphs.join('\n\n') : null };
  } catch {
    return { outcome: 'retry', image: null, text: null };
  }
}

async function runLookUps(
  db: Db,
  rows: { id: string; url: string }[],
  concurrency: number,
  fetchPage: (url: string) => Promise<Page>,
): Promise<{ checked: number; found: number; none: number; retry: number }> {
  const tally: Record<Outcome, number> = { found: 0, none: 0, retry: 0 };
  // A host that rate-limits is not asked again this pass: hammering it gets the whole host (feed included) blocked.
  // A 5xx or timeout is that article's own failure, so the host's other articles are still fetched.
  const resting = new Set<string>();
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const item = rows[next++];
      const host = new URL(item.url).host;
      if (resting.has(host)) {
        tally.retry++;
        continue;
      }
      const r = await fetchPage(item.url);
      if (r.limited) resting.add(host);
      tally[r.outcome]++;
      if (r.outcome !== 'retry') {
        await db.query(`update items set image_url = $2, article_text = $3, image_checked_at = now() where id = $1`, [item.id, r.image, r.text]);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return { checked: rows.length, ...tally };
}

/**
 * Looks up pictures and paragraph text for article items that produced claims and were never checked, newest first.
 * Streams and CoinGecko treasury rows have no article page, so only feed and news items are fetched.
 */
export async function fetchImages(db: Db, limit = 100, concurrency = 4) {
  const { rows } = await db.query<{ id: string; url: string }>(
    `select i.id, i.url from items i join sources src on src.id = i.source_id
     where i.image_checked_at is null and src.kind in ('rss', 'coingecko')
       and exists (select 1 from signals s where s.item_id = i.id)
     order by i.ingested_at desc limit $1`,
    [limit],
  );
  return runLookUps(db, rows, concurrency, lookUp);
}

/**
 * Fetches full article text (and image metadata) for short triaged-in rss/coingecko items before episode building.
 */
export async function fetchArticleText(
  db: Db,
  opts: { limit?: number | null; concurrency?: number; maxAgeDays?: number | null; lookUp?: (url: string) => Promise<Page> } = {},
): Promise<{ checked: number; found: number; none: number; retry: number }> {
  const { limit = 100, concurrency = 4, maxAgeDays = null, lookUp: fetchPage = lookUp } = opts;
  const { rows } = await db.query<{ id: string; url: string }>(
    `select i.id, i.url from items i join sources src on src.id = i.source_id
     where i.triage = 'in' and i.story_of is null and i.stream_session_id is null
       and i.image_checked_at is null and src.kind in ('rss', 'coingecko')
       and length(coalesce(i.article_text, i.body)) < $1
       and ($2::int is null or coalesce(i.published_at, i.ingested_at) > now() - make_interval(days => $2::int))
     order by i.ingested_at desc, i.id desc limit $3`,
    [MIN_ARTICLE_CHARS, maxAgeDays, limit],
  );
  return runLookUps(db, rows, concurrency, fetchPage);
}
