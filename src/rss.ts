import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

export type FeedItem = { url: string; title: string; body: string; published_at: Date | null };

// SEC and BLS refuse browser user agents and require a declared bot with a contact address.
const USER_AGENT = 'fiber-news-research admin@example.org';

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

export function feedItem(link: unknown, title: unknown, body: unknown, date: unknown): FeedItem[] {
  const raw = cleanText(link);
  const text = cleanText(title);
  // BEA writes some links without a scheme ("www.bea.gov/news/...").
  const url = raw && !/^[a-z]+:\/\//i.test(raw) ? `https://${raw}` : raw;
  if (!url || !text || !URL.canParse(url)) return [];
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
  const doc = parser.parse(xml);
  // RSS 1.0 (RDF) puts items beside the channel rather than inside it.
  const items: Record<string, unknown>[] = doc?.rss?.channel?.item ?? doc?.['rdf:RDF']?.item ?? [];
  return items.flatMap((it) => feedItem(it.link, it.title, it.description, it.pubDate ?? it['dc:date']));
}

/** A non-2xx answer; `retryAfter` is the raw Retry-After header, which poll's backoff reads. */
export class HttpError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;
  constructor(status: number, retryAfter: string | null) {
    super(`HTTP ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export const httpError = (res: Response) => new HttpError(res.status, res.headers.get('retry-after'));

export async function fetchFeed(url: string): Promise<FeedItem[]> {
  const res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw httpError(res);
  return parseFeed(await res.text());
}
