import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

export type FeedItem = { url: string; title: string; body: string; published_at: Date | null };

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: (name) => name === 'item' });

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] !== '#') return NAMED[ref.toLowerCase()] ?? whole;
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return String.fromCodePoint(code);
  });
}

export function cleanText(s: unknown): string {
  return decodeEntities(String(s ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function canonicalUrl(raw: string): string {
  const u = new URL(raw.trim());
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) if (key.toLowerCase().startsWith('utm_')) u.searchParams.delete(key);
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.toString().replace(/\/$/, '');
}

export function itemId(url: string): string {
  return createHash('sha256').update(canonicalUrl(url)).digest('hex');
}

const atomParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  isArray: (name) => name === 'entry' || name === 'link',
});

function feedItem(link: unknown, title: unknown, body: unknown, date: unknown): FeedItem[] {
  const url = cleanText(link);
  const text = cleanText(title);
  if (!url || !text) return [];
  const published = date ? new Date(String(date)) : null;
  return [{
    url: canonicalUrl(url),
    title: text,
    body: cleanText(body),
    published_at: published && !Number.isNaN(published.getTime()) ? published : null,
  }];
}

// Atom elements with attributes, such as <title type="html">, parse to objects holding the text under #text.
const atomText = (v: unknown) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)['#text'] : v);

type AtomEntry = Record<string, any>;

function parseAtom(entries: AtomEntry[]): FeedItem[] {
  return entries.flatMap((e) => {
    const link = (e.link ?? []).find((l: AtomEntry) => !l.rel || l.rel === 'alternate')?.href;
    const body = e['media:group']?.['media:description'] ?? e.summary ?? e.content;
    return feedItem(link, atomText(e.title), atomText(body), e.published ?? e.updated);
  });
}

export function parseFeed(xml: string): FeedItem[] {
  const atom = atomParser.parse(xml)?.feed;
  if (atom) return parseAtom(atom.entry ?? []);
  const items: Record<string, unknown>[] = parser.parse(xml)?.rss?.channel?.item ?? [];
  return items.flatMap((it) => feedItem(it.link, it.title, it.description, it.pubDate));
}

export async function fetchFeed(url: string): Promise<FeedItem[]> {
  const res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseFeed(await res.text());
}
