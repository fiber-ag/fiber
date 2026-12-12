import type { AliasRow } from '../registry.ts';
import { buildMatcher } from '../triage.ts';

export type Proposal = {
  name: string;
  phrases: string[];
  posts: number[];
  targets: string[];
};

export type InputPost = {
  n: number;
  item_id: string;
  author_id: string;
  text: string;
};

export type VerifyContext = {
  posts: InputPost[];
  aliases: AliasRow[];
  entityAliases: AliasRow[];
  existingIds: Set<string>;
  blocked: { ids: Set<string>; phrases: Set<string> };
  priceable: Set<string>;
  minAuthors: number;
  floodShare: number;
};

export type Verified = {
  id: string;
  name: string;
  phrases: string[];
  targets: string[];
  authors: string[];
  items: string[];
};

const MAX_SLUG_LENGTH = 40;
const MIN_PHRASES = 2;
const MAX_TARGETS = 3;

export function topicSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '');
}

export function minAuthors(followed: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FIBER_TOPIC_MIN_AUTHORS?.trim();
  if (raw) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`FIBER_TOPIC_MIN_AUTHORS must be an integer >= 1, got ${env.FIBER_TOPIC_MIN_AUTHORS}`);
    }
    return n;
  }
  return Math.max(2, Math.round(followed / 60));
}

function phraseFitsWindow(phrase: string, posts: InputPost[], floodShare: number): boolean {
  if (posts.length === 0) return false;
  const match = buildMatcher([{ entity_id: 'check', alias: phrase, mode: 'word_ci' }]);
  let matched = 0;
  for (const post of posts) {
    if (match(post.text).length > 0) matched++;
  }
  return matched > 0 && matched / posts.length <= floodShare;
}

export function verifyProposals(
  proposals: Proposal[],
  ctx: VerifyContext,
): { kept: Verified[]; refused: { name: string; reason: string }[] } {
  const existingAliases = new Set(ctx.aliases.map((a) => a.alias.trim().toLowerCase()));
  const blockedPhrases = new Set([...ctx.blocked.phrases].map((p) => p.trim().toLowerCase()));
  const matchEntity = buildMatcher(ctx.entityAliases);
  const keptIds = new Set<string>();
  const keptPhrases = new Set<string>();
  const kept: Verified[] = [];
  const refused: { name: string; reason: string }[] = [];

  for (const proposal of proposals) {
    const slug = topicSlug(proposal.name);
    if (!slug) {
      refused.push({ name: proposal.name, reason: 'empty slug' });
      continue;
    }
    const id = `t:${slug}`;
    if (ctx.existingIds.has(id)) {
      refused.push({ name: proposal.name, reason: `topic ${id} already exists` });
      continue;
    }
    if (ctx.blocked.ids.has(id)) {
      refused.push({ name: proposal.name, reason: `topic ${id} is retracted` });
      continue;
    }
    if (keptIds.has(id)) {
      refused.push({ name: proposal.name, reason: `duplicate topic ${id} in run` });
      continue;
    }

    const phrases: string[] = [];
    const seen = new Set<string>();
    for (const raw of proposal.phrases) {
      const phrase = raw.trim();
      if (!phrase) continue;
      const key = phrase.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (existingAliases.has(key)) continue;
      if (blockedPhrases.has(key)) continue;
      if (keptPhrases.has(key)) continue;
      if (matchEntity(phrase).length > 0) continue;
      if (!phraseFitsWindow(phrase, ctx.posts, ctx.floodShare)) continue;
      phrases.push(phrase);
    }

    if (phrases.length < MIN_PHRASES) {
      refused.push({
        name: proposal.name,
        reason: `fewer than ${MIN_PHRASES} surviving phrases (${phrases.length})`,
      });
      continue;
    }

    const match = buildMatcher(phrases.map((alias) => ({ entity_id: id, alias, mode: 'word_ci' as const })));
    const authorSet = new Set<string>();
    const itemSet = new Set<string>();
    let matchedPosts = 0;
    for (const post of ctx.posts) {
      if (match(post.text).length > 0) {
        matchedPosts++;
        authorSet.add(post.author_id);
        itemSet.add(post.item_id);
      }
    }

    if (ctx.posts.length > 0 && matchedPosts / ctx.posts.length > ctx.floodShare * 2) {
      refused.push({
        name: proposal.name,
        reason: `combined phrases match ${matchedPosts}/${ctx.posts.length} posts (max ${Math.round(ctx.floodShare * 2 * 100)}%)`,
      });
      continue;
    }

    const authors = [...authorSet];
    if (authors.length < ctx.minAuthors) {
      refused.push({
        name: proposal.name,
        reason: `only ${authors.length} distinct authors matched (min ${ctx.minAuthors})`,
      });
      continue;
    }

    const targets = [...new Set(proposal.targets.filter((t) => ctx.priceable.has(t)))].slice(0, MAX_TARGETS);
    keptIds.add(id);
    for (const phrase of phrases) keptPhrases.add(phrase.toLowerCase());
    kept.push({
      id,
      name: proposal.name.trim(),
      phrases,
      targets,
      authors,
      items: [...itemSet],
    });
  }

  return { kept, refused };
}
