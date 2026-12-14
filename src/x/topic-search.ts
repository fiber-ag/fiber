import { transaction, type Db } from '../db/pool.ts';
import { insertItem } from '../poll.ts';
import { loadAliases, type AliasRow } from '../registry.ts';
import { itemId } from '../rss.ts';
import { buildMatcher } from '../triage.ts';
import {
  DEFAULT_X_MONTHLY_MAX,
  DEFAULT_X_TOPIC_SHARE,
  topicPassRanToday,
  xBudget,
  xRunUsage,
} from './budget.ts';
import { passesAccountFilter, upsertAuthor } from './crowd.ts';
import { normHandle, parsePosts, postItem, type XPost } from './posts.ts';
import {
  apifySearcher,
  DEFAULT_X_ACTOR,
  formatXTime,
  isTimeoutOrAbort,
  recordRun,
  type Searcher,
} from './read.ts';

export const DEFAULT_X_TOPIC_MIN_LIKES = 20;
export const DEFAULT_X_TOPIC_MAX = 50;

const MAX_QUERY_LEN = 500;
const DAY_MS = 86_400_000;
const ACTIVE_DAYS = 14;

type ActiveTopic = {
  id: string;
  aliases: AliasRow[];
};

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer >= ${min}, got ${env[key]}`);
  return n;
}

export function buildTopicQuery(phrases: string[], minLikes: number, since: Date): string {
  const suffix = `min_faves:${minLikes} -filter:replies since:${formatXTime(since)}`;
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of phrases) {
    const p = raw.replaceAll('"', '').trim();
    if (!p) continue;
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(p);
  }
  if (cleaned.length === 0) throw new Error('buildTopicQuery requires at least one non-empty phrase');

  const kept: string[] = [];
  for (const phrase of cleaned) {
    const term = `"${phrase}"`;
    const candidate = `(${kept.length === 0 ? term : `${kept.join(' OR ')} OR ${term}`}) ${suffix}`;
    if (candidate.length <= MAX_QUERY_LEN) {
      kept.push(term);
    } else if (kept.length === 0) {
      const maxPhraseLen = Math.max(1, MAX_QUERY_LEN - suffix.length - 5);
      kept.push(`"${phrase.slice(0, maxPhraseLen)}"`);
      break;
    } else {
      break;
    }
  }
  return `(${kept.join(' OR ')}) ${suffix}`;
}

async function loadActiveTopics(db: Db, cutoff: Date): Promise<ActiveTopic[]> {
  const topicRows = (
    await db.query<{ id: string }>(
      `with topic_activity as (
         select
           e.id,
           greatest(
             case when e.created_at >= $1 then e.created_at end,
             (
               select max(i.ingested_at)
               from item_mentions im
               join items i on i.id = im.item_id
               left join x_accounts xa
                 on i.source_id = 'x'
                and xa.handle = lower(regexp_replace(btrim(i.x_handle), '^@', ''))
                and xa.status in ('active', 'dormant')
               where im.entity_id = e.id
                 and i.ingested_at >= $1
                 and (i.source_id <> 'x' or xa.handle is not null)
             )
           ) as last_activity
         from entities e
         where e.type = 'topic'
           and coalesce(e.meta->>'status', '') <> 'retracted'
           and exists (select 1 from entity_aliases a where a.entity_id = e.id)
       )
       select id
       from topic_activity
       where last_activity is not null
       order by last_activity desc, id asc`,
      [cutoff],
    )
  ).rows;

  if (topicRows.length === 0) return [];

  const topicIds = topicRows.map((r) => r.id);
  const aliasRows = (
    await db.query<AliasRow>(
      `select entity_id, alias, mode
       from entity_aliases
       where entity_id = any($1::text[])
       order by entity_id asc, lower(alias) asc, alias collate "C" asc`,
      [topicIds],
    )
  ).rows;

  const aliasesByTopic = new Map<string, AliasRow[]>();
  for (const row of aliasRows) {
    let list = aliasesByTopic.get(row.entity_id);
    if (!list) {
      list = [];
      aliasesByTopic.set(row.entity_id, list);
    }
    list.push(row);
  }

  return topicIds
    .map((id) => ({ id, aliases: aliasesByTopic.get(id) ?? [] }))
    .filter((t) => t.aliases.length > 0);
}

export async function searchTopicsOnce(
  db: Db,
  opts?: { search?: Searcher; now?: () => number; env?: NodeJS.ProcessEnv },
): Promise<{ topics: number; stored: number; dropped: number; capped: boolean }> {
  const now = opts?.now ?? Date.now;
  const env = opts?.env ?? process.env;
  const actor = env.FIBER_X_ACTOR?.trim() || DEFAULT_X_ACTOR;
  const budget = xBudget(env);
  const topicShareMax = Math.floor(budget.dailyItems * DEFAULT_X_TOPIC_SHARE);
  const monthlyMax = envInt(env, 'FIBER_X_MONTHLY_MAX', DEFAULT_X_MONTHLY_MAX, 0);
  const minLikes = envInt(env, 'FIBER_X_TOPIC_MIN_LIKES', DEFAULT_X_TOPIC_MIN_LIKES, 0);
  const topicMax = envInt(env, 'FIBER_X_TOPIC_MAX', DEFAULT_X_TOPIC_MAX, 1);

  const nowMs = now();
  const rawTopicEvery = env.FIBER_X_TOPIC_EVERY_MS?.trim();
  const topicEveryMs = rawTopicEvery ? Number(rawTopicEvery) : null;
  if (topicEveryMs !== null && Number.isFinite(topicEveryMs) && topicEveryMs > 0) {
    const recent = (await db.query(
      `select exists (select 1 from x_runs where pass = 'topic' and started_at > $1) as ran`,
      [new Date(nowMs - topicEveryMs)],
    )).rows[0].ran as boolean;
    if (recent) return { topics: 0, stored: 0, dropped: 0, capped: false };
  } else if (await topicPassRanToday(db, nowMs)) {
    return { topics: 0, stored: 0, dropped: 0, capped: false };
  }

  const since = new Date(nowMs - DAY_MS);
  const activeTopics = await loadActiveTopics(db, new Date(nowMs - ACTIVE_DAYS * DAY_MS));

  if (activeTopics.length === 0) {
    await recordRun(db, new Date(now()), actor, [], since, 0, null, null, 'topic', budget.usdPer1k);
    return { topics: 0, stored: 0, dropped: 0, capped: false };
  }

  const usage = await xRunUsage(db, nowMs);
  let usedToday = usage.used_today;
  let usedMonth = usage.used_month;
  let topicUsedToday = usage.topic_today;

  if (
    topicShareMax - topicUsedToday <= 0 ||
    budget.dailyItems - usedToday <= 0 ||
    monthlyMax - usedMonth <= 0
  ) {
    await recordRun(db, new Date(now()), actor, [], since, 0, null, null, 'topic', budget.usdPer1k);
    return { topics: 0, stored: 0, dropped: 0, capped: true };
  }

  let search = opts?.search;
  const fullMatch = buildMatcher(await loadAliases(db));
  const accountRows = (
    await db.query<{ handle: string; entity_id: string | null; status: string }>(
      `select handle, entity_id, status from x_accounts`,
    )
  ).rows;
  const entityIdByHandle = new Map<string, string>();
  const removedHandles = new Set<string>();
  for (const r of accountRows) {
    const h = normHandle(r.handle);
    if (r.entity_id) entityIdByHandle.set(h, r.entity_id);
    if (r.status === 'removed') removedHandles.add(h);
  }

  let topics = 0;
  let stored = 0;
  let dropped = 0;
  let capped = false;
  let recorded = false;

  for (const topic of activeTopics) {
    const topicShareLeft = topicShareMax - topicUsedToday;
    const dailyLeft = budget.dailyItems - usedToday;
    const monthlyLeft = monthlyMax - usedMonth;
    const remaining = Math.min(topicShareLeft, dailyLeft, monthlyLeft);
    if (remaining <= 0) {
      capped = true;
      break;
    }
    const maxItems = Math.min(topicMax, remaining);

    const phrases = topic.aliases.map((a) => a.alias).filter((a) => a.replaceAll('"', '').trim().length > 0);
    if (phrases.length === 0) continue;

    search ??= apifySearcher(env);
    const query = buildTopicQuery(phrases, minLikes, since);
    const startedAt = new Date(now());
    const handles = [`topic:${topic.id}`];

    let result: { raw: unknown[]; cost_usd: number | null };
    try {
      result = await search(query, maxItems);
    } catch (err) {
      const msg = (err as Error).message || String(err);
      const charged = isTimeoutOrAbort(err) ? maxItems : 0;
      usedToday += charged;
      usedMonth += charged;
      topicUsedToday += charged;
      topics++;
      console.log(`x topic ${topic.id}: failed: ${msg}`);
      await recordRun(db, startedAt, actor, handles, since, charged, null, msg, 'topic', budget.usdPer1k);
      recorded = true;
      const capHit = topicUsedToday >= topicShareMax || usedToday >= budget.dailyItems || usedMonth >= monthlyMax;
      if (maxItems < topicMax && charged >= maxItems && capHit) capped = true;
      continue;
    }

    usedToday += result.raw.length;
    usedMonth += result.raw.length;
    topicUsedToday += result.raw.length;
    const { posts, skipped } = parsePosts(result.raw);
    const topicMatch = buildMatcher(topic.aliases);
    const kept: XPost[] = [];
    let topicDropped = skipped.length;
    for (const post of posts) {
      const handle = normHandle(post.handle);
      const searchableText = post.quoted?.text ? `${post.text}\n${post.quoted.text}` : post.text;
      if (
        (post.kind === 'post' || post.kind === 'quote') &&
        topicMatch(searchableText).length > 0 &&
        !removedHandles.has(handle) &&
        passesAccountFilter(post.author, nowMs)
      ) {
        kept.push(post);
      } else {
        topicDropped++;
      }
    }

    let topicStored = 0;
    try {
      if (kept.length > 0) {
        await transaction(db, async (client) => {
          for (const post of kept) {
            const handle = normHandle(post.handle);
            const authorId = entityIdByHandle.get(handle) ?? null;
            const authorName = post.author.name || handle;
            const item = postItem(post, authorName);
            const r = await insertItem(
              client,
              'x',
              itemId(item.url),
              item,
              fullMatch,
              null,
              authorId,
              handle,
              post.likes,
              post.meta ?? null,
            );
            if (r.inserted) topicStored++;
            await upsertAuthor(client, post);
          }
        });
      }
    } catch (err) {
      const msg = (err as Error).message || String(err);
      topics++;
      console.log(`x topic ${topic.id}: failed: ${msg}`);
      await recordRun(db, startedAt, actor, handles, since, result.raw.length, result.cost_usd, msg, 'topic', budget.usdPer1k);
      recorded = true;
      continue;
    }

    await recordRun(db, startedAt, actor, handles, since, result.raw.length, result.cost_usd, null, 'topic', budget.usdPer1k);
    recorded = true;
    topics++;
    stored += topicStored;
    dropped += topicDropped;
    const capHit = topicUsedToday >= topicShareMax || usedToday >= budget.dailyItems || usedMonth >= monthlyMax;
    if (maxItems < topicMax && result.raw.length >= maxItems && capHit) {
      capped = true;
    }
  }

  if (!recorded) {
    await recordRun(db, new Date(now()), actor, [], since, 0, null, null, 'topic', budget.usdPer1k);
  }

  return { topics, stored, dropped, capped };
}
