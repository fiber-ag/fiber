import type { Db } from './db/pool.ts';
import { normalize } from './extract.ts';

export const STORY_THRESHOLD = 0.6;
export const STORY_WINDOW_HOURS = 48;

const STOP = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'as', 'at', 'by', 'with', 'from', 'is',
  'are', 'was', 'be', 'its', 'it', 'this', 'that', 'after', 'over', 'into', 'amid', 'says', 'said']);

export function titleTokens(title: string): Set<string> {
  const words = normalize(title).toLowerCase().replace(/'s\b/g, '').split(/[^\p{L}\p{N}$.%]+/u);
  return new Set(words.map((w) => w.replace(/^\.+|\.+$/g, '')).filter((w) => w.length > 1 && !STOP.has(w)));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const t of a) if (b.has(t)) both++;
  return both / (a.size + b.size - both);
}

export type StoryCandidate = { id: string; source_id: string; title: string; entities: string[] };

// The most similar earlier title from another source that shares an entity. Same-source repeats never count:
// a feed's monthly releases share most of their title words.
export function closestStory(item: Omit<StoryCandidate, 'id'>, earlier: StoryCandidate[]): { id: string; score: number } | null {
  const tokens = titleTokens(item.title);
  const ids = new Set(item.entities);
  let best: { id: string; score: number } | null = null;
  for (const e of earlier) {
    if (e.source_id === item.source_id || !e.entities.some((id) => ids.has(id))) continue;
    const score = jaccard(tokens, titleTokens(e.title));
    if (!best || score > best.score) best = { id: e.id, score };
  }
  return best;
}

export function sameStory(item: Omit<StoryCandidate, 'id'>, earlier: StoryCandidate[], threshold = STORY_THRESHOLD): string | null {
  const best = closestStory(item, earlier);
  return best && best.score >= threshold ? best.id : null;
}

// RSS items sent to extraction in the 48 h before this one, sharing an entity, that are not themselves repeats.
export async function earlierStories(db: Db, item: { id: string; entities: string[] }): Promise<StoryCandidate[]> {
  return (await db.query(
    `select i.id, i.source_id, i.title, array_agg(m.entity_id order by m.entity_id) as entities
     from items i
     join sources src on src.id = i.source_id
     join item_mentions m on m.item_id = i.id
     where i.id <> $1 and i.story_of is null and src.kind = 'rss'
       and i.ingested_at between (select ingested_at from items where id = $1) - make_interval(hours => $3)
                             and (select ingested_at from items where id = $1)
       and exists (select 1 from llm_calls c where c.item_id = i.id and c.step = 'extract')
       and i.id in (select item_id from item_mentions where entity_id = any($2))
     group by i.id`,
    [item.id, item.entities, STORY_WINDOW_HOURS],
  )).rows;
}
