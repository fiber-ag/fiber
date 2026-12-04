import type { Db } from './db/pool.ts';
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

/** Paragraph text shorter than this is navigation, captions or bylines rather than the story. */
const MIN_PARAGRAPH = 60;

/**
 * The story's paragraphs, in order: the <p> text inside <article> when the page marks one up, else every <p>.
 * Scripts, styles and markup are stripped; short fragments (menus, captions, bylines) are dropped.
 */
export function articleParagraphs(html: string): string[] {
  const body = html.replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  const scope = body.match(/<article\b[\s\S]*<\/article>/i)?.[0] ?? body;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of scope.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const text = cleanText(m[1]);
    if (text.length < MIN_PARAGRAPH || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

type Outcome = 'found' | 'none' | 'retry';

type Page = { outcome: Outcome; image: string | null; text: string | null };

async function lookUp(url: string): Promise<Page> {
  try {
    const res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(10_000), redirect: 'follow' });
    // Rate limits and outages are temporary; paywalls and missing pages are not.
    if (res.status === 429 || res.status >= 500) return { outcome: 'retry', image: null, text: null };
    if (!res.ok) return { outcome: 'none', image: null, text: null };
    const html = (await res.text()).slice(0, PAGE_BYTES);
    const image = ogImage(html.slice(0, HEAD_BYTES), res.url || url);
    const paragraphs = articleParagraphs(html);
    return { outcome: image ? 'found' : 'none', image, text: paragraphs.length ? paragraphs.join('\n\n') : null };
  } catch {
    return { outcome: 'retry', image: null, text: null };
  }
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
  const tally: Record<Outcome, number> = { found: 0, none: 0, retry: 0 };
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const item = rows[next++];
      const r = await lookUp(item.url);
      tally[r.outcome]++;
      if (r.outcome !== 'retry') {
        await db.query(`update items set image_url = $2, article_text = $3, image_checked_at = now() where id = $1`, [item.id, r.image, r.text]);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { checked: rows.length, ...tally };
}
