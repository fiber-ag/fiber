import type { FeedItem } from '../rss.ts';

export type XPostAuthor = {
  name: string;
  followers: number | null;
  automated: boolean;
  created_at: Date | null;
};

export type XPost = {
  id: string;
  url: string;
  handle: string;
  text: string;
  created_at: Date;
  kind: 'post' | 'quote' | 'reply' | 'retweet';
  quoted_url: string | null;
  likes: number;
  author: XPostAuthor;
};

export const VALID_HANDLE = /^[a-z0-9_]{1,15}$/;

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };
const decodeText = (s: string) => s.replace(/&(?:amp|lt|gt);/g, (m) => ENTITIES[m]);
const postUrl = (handle: string, id: string) => `https://x.com/${normHandle(handle)}/status/${id}`;

export function normHandle(h: string): string {
  return h.trim().replace(/^@/, '').toLowerCase();
}

export function parsePosts(raw: unknown[]): { posts: XPost[]; skipped: string[] } {
  const posts: XPost[] = [];
  const skipped: string[] = [];

  for (let i = 0; i < raw.length; i++) {
    const row = raw[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      skipped.push(`row ${i}: not an object`);
      continue;
    }
    const r = row as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id) {
      skipped.push(`row ${i}: missing id`);
      continue;
    }
    const author = r.author && typeof r.author === 'object' ? (r.author as Record<string, unknown>) : null;
    const handle = typeof author?.userName === 'string' ? author.userName.trim().replace(/^@/, '') : '';
    if (!handle) {
      skipped.push(`${id}: missing author handle`);
      continue;
    }
    const createdAt = typeof r.createdAt === 'string' && r.createdAt.trim() ? new Date(r.createdAt) : null;
    if (!createdAt || Number.isNaN(createdAt.getTime())) {
      skipped.push(`${id}: invalid createdAt`);
      continue;
    }

    const quoted = r.quoted_tweet && typeof r.quoted_tweet === 'object' ? (r.quoted_tweet as Record<string, unknown>) : null;
    const kind: XPost['kind'] =
      r.isRetweet === true || r.retweeted_tweet != null ? 'retweet'
      : r.isReply === true ? 'reply'
      : r.isQuote === true || r.quoted_tweet != null ? 'quote'
      : 'post';
    const quoted_url = kind === 'quote' && typeof quoted?.url === 'string' && quoted.url ? quoted.url : null;
    const text = typeof r.text === 'string' ? decodeText(r.text) : '';
    const likes = typeof r.likeCount === 'number' && Number.isFinite(r.likeCount) && r.likeCount >= 0 ? Math.trunc(r.likeCount) : 0;
    const authorName = typeof author?.name === 'string' ? author.name.trim() : '';
    const authorFollowers =
      typeof author?.followers === 'number' && Number.isFinite(author.followers) && author.followers >= 0
        ? Math.trunc(author.followers)
        : null;
    const authorAutomated = author?.isAutomated === true;
    const authorCreatedRaw = typeof author?.createdAt === 'string' && author.createdAt.trim() ? new Date(author.createdAt) : null;
    const authorCreatedAt = authorCreatedRaw && !Number.isNaN(authorCreatedRaw.getTime()) ? authorCreatedRaw : null;

    posts.push({
      id,
      url: postUrl(handle, id),
      handle,
      text,
      created_at: createdAt,
      kind,
      quoted_url,
      likes,
      author: {
        name: authorName,
        followers: authorFollowers,
        automated: authorAutomated,
        created_at: authorCreatedAt,
      },
    });
  }

  return { posts, skipped };
}

export function postItem(p: XPost, authorName: string): FeedItem {
  return {
    url: postUrl(p.handle, p.id),
    title: `${authorName} on X`,
    body: p.kind === 'quote' && p.quoted_url ? `${p.text}\n\n(quoting ${p.quoted_url})` : p.text,
    published_at: p.created_at,
  };
}
