import type { FeedItem } from '../rss.ts';

export type XPostAuthor = {
  name: string;
  followers: number | null;
  automated: boolean;
  created_at: Date | null;
  avatar_url?: string | null;
};

export type XQuotedPost = {
  url: string | null;
  handle: string | null;
  name: string | null;
  text: string | null;
  likes: number | null;
};

export type XEngagement = {
  likes: number;
  retweets: number | null;
  replies: number | null;
  quotes: number | null;
  views: number | null;
  bookmarks: number | null;
};

export type XPostMeta = {
  kind: 'post' | 'quote' | 'reply' | 'retweet';
  quoted: XQuotedPost | null;
  engagement: XEngagement;
  author_bio: string | null;
  author_verified: boolean;
  author_affiliate: string | null;
};

export type XPost = {
  id: string;
  url: string;
  handle: string;
  text: string;
  created_at: Date;
  kind: 'post' | 'quote' | 'reply' | 'retweet';
  quoted_url: string | null;
  quoted?: XQuotedPost | null;
  likes: number;
  author: XPostAuthor;
  meta?: XPostMeta;
};

export const VALID_HANDLE = /^[a-z0-9_]{1,15}$/;

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };
const decodeText = (s: string) => s.replace(/&(?:amp|lt|gt);/g, (m) => ENTITIES[m]);
const postUrl = (handle: string, id: string) => `https://x.com/${normHandle(handle)}/status/${id}`;

export function normHandle(h: string): string {
  return h.trim().replace(/^@/, '').toLowerCase();
}

/** Extracts a high-res pbs.twimg.com profile picture URL, rejecting Twitter's default silhouette. */
export function parseAuthorAvatar(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('https://') || !URL.canParse(trimmed)) return null;
  if (trimmed.includes('/default_profile_images/')) return null;
  const url = new URL(trimmed);
  if (url.hostname === 'pbs.twimg.com' && url.pathname.startsWith('/profile_images/')) {
    url.pathname = url.pathname.replace(/_(?:normal|mini|bigger)(?=\.[a-z0-9]+$)/i, '_400x400');
  }
  return url.href;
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
    const optCount = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
    const quotedAuthor =
      quoted?.author && typeof quoted.author === 'object' ? (quoted.author as Record<string, unknown>) : null;
    const quoted_url = kind === 'quote' && typeof quoted?.url === 'string' && quoted.url ? quoted.url : null;
    const quotedHandleRaw = typeof quotedAuthor?.userName === 'string' ? normHandle(quotedAuthor.userName) : '';
    const quotedName = typeof quotedAuthor?.name === 'string' && quotedAuthor.name.trim() ? quotedAuthor.name.trim() : null;
    const quotedText = typeof quoted?.text === 'string' && quoted.text.trim() ? decodeText(quoted.text.trim()) : null;
    const quotedInfo: XQuotedPost | null =
      kind === 'quote' && (quoted_url || quotedText || quotedHandleRaw)
        ? {
            url: quoted_url,
            handle: quotedHandleRaw || null,
            name: quotedName,
            text: quotedText,
            likes: optCount(quoted?.likeCount),
          }
        : null;
    const text = typeof r.text === 'string' ? decodeText(r.text) : '';
    const likes = optCount(r.likeCount) ?? 0;
    const authorName = typeof author?.name === 'string' ? author.name.trim() : '';
    const authorFollowers = optCount(author?.followers);
    const authorAutomated = author?.isAutomated === true;
    const authorCreatedRaw = typeof author?.createdAt === 'string' && author.createdAt.trim() ? new Date(author.createdAt) : null;
    const authorCreatedAt = authorCreatedRaw && !Number.isNaN(authorCreatedRaw.getTime()) ? authorCreatedRaw : null;
    const authorAvatar = parseAuthorAvatar(author?.profilePicture);
    const authorBio = typeof author?.description === 'string' && author.description.trim() ? decodeText(author.description.trim()) : null;
    const authorVerified = author?.isBlueVerified === true || author?.isVerified === true;
    const affLabel =
      author?.affiliatesHighlightedLabel && typeof author.affiliatesHighlightedLabel === 'object'
        ? ((author.affiliatesHighlightedLabel as Record<string, unknown>).label as Record<string, unknown> | undefined)
        : undefined;
    const authorAffiliate =
      typeof affLabel?.description === 'string' && affLabel.description.trim() ? affLabel.description.trim() : null;

    const meta: XPostMeta = {
      kind,
      quoted: quotedInfo,
      engagement: {
        likes,
        retweets: optCount(r.retweetCount),
        replies: optCount(r.replyCount),
        quotes: optCount(r.quoteCount),
        views: optCount(r.viewCount),
        bookmarks: optCount(r.bookmarkCount),
      },
      author_bio: authorBio,
      author_verified: authorVerified,
      author_affiliate: authorAffiliate,
    };

    posts.push({
      id,
      url: postUrl(handle, id),
      handle,
      text,
      created_at: createdAt,
      kind,
      quoted_url,
      quoted: quotedInfo,
      likes,
      author: {
        name: authorName,
        followers: authorFollowers,
        automated: authorAutomated,
        created_at: authorCreatedAt,
        avatar_url: authorAvatar,
      },
      meta,
    });
  }

  return { posts, skipped };
}

export function postItem(p: XPost, authorName: string): FeedItem {
  let body = p.text;
  if (p.kind === 'quote') {
    if (p.quoted?.text) {
      const who = p.quoted.handle ? `@${p.quoted.handle}` : p.quoted.name ?? 'post';
      const ref = p.quoted.url ? ` (${p.quoted.url})` : '';
      body = `${p.text}\n\n[Quoting ${who}${ref}: ${p.quoted.text}]`;
    } else if (p.quoted_url) {
      body = `${p.text}\n\n(quoting ${p.quoted_url})`;
    }
  }
  return {
    url: postUrl(p.handle, p.id),
    title: `${authorName} on X`,
    body,
    published_at: p.created_at,
  };
}
