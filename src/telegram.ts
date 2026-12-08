// Public Telegram channels, read from their web preview (t.me/s/<channel>): no account, no bot token.
import { cleanText, type FeedItem } from './rss.ts';

/** Posts on a t.me/s/<channel> page. A post's text is its first paragraph; the rest is the channel's footer and source link. */
export function parseChannel(html: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const block of html.split('data-post="').slice(1)) {
    const post = block.slice(0, block.indexOf('"'));
    const text = /class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block)?.[1];
    if (!text) continue; // photo or video without a caption
    const body = cleanText(text.split(/<br\s*\/?>\s*<br\s*\/?>/)[0]);
    if (!body) continue;
    const date = /datetime="([^"]+)"/.exec(block)?.[1];
    items.push({
      url: `https://t.me/${post}`,
      // "JUST IN:" and "BREAKING:" lead almost every post and say nothing about the claim.
      title: body.replace(/^(JUST IN|BREAKING|NEW)\s*:\s*/i, '').slice(0, 300),
      body,
      published_at: date ? new Date(date) : null,
    });
  }
  return items;
}

export async function fetchChannel(url: string): Promise<FeedItem[]> {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (fiber news reader)' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseChannel(await res.text());
}
