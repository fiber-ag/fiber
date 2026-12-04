import { feedItem, type FeedItem } from './rss.ts';

type NewsRow = { title: string; url: string; posted_at: string; source_name: string };

export function parseNews(rows: NewsRow[]): FeedItem[] {
  return rows.flatMap((r) => feedItem(r.url, r.title, '', r.posted_at));
}

export async function fetchNews(url: string): Promise<FeedItem[]> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error('COINGECKO_API_KEY is not set');
  const res = await fetch(url, { headers: { 'x-cg-pro-api-key': key }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseNews(await res.json());
}
