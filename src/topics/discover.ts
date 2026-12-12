import type pg from 'pg';
import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import { CATEGORY_IDS, MACRO_MARKETS } from '../classify.ts';
import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';
import { loadAliases, type AliasRow } from '../registry.ts';
import { buildMatcher } from '../triage.ts';
import {
  minAuthors,
  topicSlug,
  verifyProposals,
  type InputPost,
  type Proposal,
  type Verified,
  type VerifyContext,
} from './verify.ts';

export const TOPICS_PROMPT = 'v1';

const DAY_MS = 86_400_000;
const INPUT_WINDOW_DAYS = 7;
const REREAD_WINDOW_DAYS = 90;
const MAX_POST_CHARS = 280;
const MAX_INPUT_CHARS = 300_000;
const MAX_PHRASES = 6;
const FLOOD_SHARE = 0.15;

export type DiscoveryInput = {
  posts: InputPost[];
  handles: Map<string, string>;
  existingTopics: string[];
  priceable: string[];
  ctx: VerifyContext;
};

type TopicsAgentInput = DiscoveryInput & { now: Date };

type StoreResult = {
  proposed: number;
  created: string[];
  refused: { name: string; reason: string }[];
  reread: number;
};

export type DiscoverResult = StoreResult & { cost_usd: number };

function compactText(body: string): string {
  return body.replace(/\s+/g, ' ').trim().slice(0, MAX_POST_CHARS);
}

export async function loadDiscoveryInput(db: Db, now: Date = new Date()): Promise<DiscoveryInput> {
  const since = new Date(now.getTime() - INPUT_WINDOW_DAYS * DAY_MS);

  const [postRes, topicRes, coinRes, aliases] = await Promise.all([
    db.query<{
      item_id: string;
      author_id: string;
      x_handle: string;
      body: string;
      posted_at: Date;
    }>(
      `select
         i.id as item_id,
         coalesce(a.entity_id, i.author_id, 'x:' || i.x_handle) as author_id,
         i.x_handle,
         i.body,
         coalesce(i.published_at, i.ingested_at) as posted_at
       from items i
       join x_accounts a on a.handle = i.x_handle
       where i.source_id = 'x'
         and a.status <> 'removed'
         and coalesce(i.published_at, i.ingested_at) >= $1
       order by i.likes desc nulls last, coalesce(i.published_at, i.ingested_at) desc, i.id desc`,
      [since],
    ),
    db.query<{ id: string; name: string; meta: Record<string, unknown> | null }>(
      `select id, name, meta
       from entities
       where type = 'topic'
       order by id asc`,
    ),
    db.query<{ coingecko_id: string }>(
      `select distinct btrim(meta->>'coingecko_id') as coingecko_id
       from entities
       where type = 'asset'
         and nullif(btrim(meta->>'coingecko_id'), '') is not null
       order by 1 asc`,
    ),
    loadAliases(db),
  ]);

  const activeAuthors = new Set(postRes.rows.map((row) => row.x_handle)).size;
  const prepared = postRes.rows.map((row) => ({
    item_id: row.item_id,
    author_id: row.author_id,
    handle: row.x_handle,
    text: compactText(row.body),
    posted_at: row.posted_at.getTime(),
  }));

  let keptCount = 0;
  let totalChars = 0;
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    const lineChars = `[${keptCount + 1}] @${p.handle}: ${p.text}`.length + (keptCount > 0 ? 1 : 0);
    if (keptCount > 0 && totalChars + lineChars > MAX_INPUT_CHARS) break;
    totalChars += lineChars;
    keptCount++;
  }

  const leftOut = prepared.length - keptCount;
  if (leftOut > 0) {
    console.log(`topics: input ${keptCount} posts, ${leftOut} left out by the cap`);
  }

  const keptRows = prepared
    .slice(0, keptCount)
    .sort((a, b) => a.posted_at - b.posted_at || (a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0));
  const handles = new Map<string, string>();
  const posts: InputPost[] = keptRows.map((row, idx) => {
    if (!handles.has(row.author_id)) handles.set(row.author_id, row.handle);
    return {
      n: idx + 1,
      item_id: row.item_id,
      author_id: row.author_id,
      text: row.text,
    };
  });

  const existingTopics: string[] = [];
  const existingIds = new Set<string>();
  const blockedIds = new Set<string>();
  const blockedPhrases = new Set<string>();

  for (const row of topicRes.rows) {
    const meta = row.meta ?? {};
    if (meta.status === 'retracted') {
      blockedIds.add(row.id);
      if (Array.isArray(meta.retracted_phrases)) {
        for (const p of meta.retracted_phrases) {
          if (typeof p === 'string' && p.trim()) blockedPhrases.add(p.trim());
        }
      }
    } else {
      existingIds.add(row.id);
      existingTopics.push(row.name);
    }
  }

  const priceable = [
    ...MACRO_MARKETS,
    ...CATEGORY_IDS.map((id) => `cat:${id}`),
    ...coinRes.rows.map((r) => `coin:${r.coingecko_id}`),
  ];

  const topicIds = new Set(topicRes.rows.map((r) => r.id));
  const entityAliases = aliases.filter((a) => !topicIds.has(a.entity_id));
  const ctx: VerifyContext = {
    posts,
    aliases,
    entityAliases,
    existingIds,
    blocked: { ids: blockedIds, phrases: blockedPhrases },
    priceable: new Set(priceable),
    minAuthors: minAuthors(activeAuthors),
    floodShare: FLOOD_SHARE,
  };

  return { posts, handles, existingTopics, priceable, ctx };
}

function parseProposals(output: unknown): Proposal[] {
  const o = output as { topics?: unknown } | null;
  if (!o || typeof o !== 'object' || !Array.isArray(o.topics)) {
    throw new Error('answer must contain a topics array');
  }
  return o.topics.map((item, idx) => {
    if (!item || typeof item !== 'object') throw new Error(`topics[${idx}] must be an object`);
    const t = item as Record<string, unknown>;
    if (typeof t.name !== 'string') throw new Error(`topics[${idx}].name must be a string`);
    if (!Array.isArray(t.phrases) || !t.phrases.every((p) => typeof p === 'string')) {
      throw new Error(`topics[${idx}].phrases must be a string array`);
    }
    if (!Array.isArray(t.posts) || !t.posts.every((n) => typeof n === 'number' && Number.isInteger(n))) {
      throw new Error(`topics[${idx}].posts must be an integer array`);
    }
    if (!Array.isArray(t.targets) || !t.targets.every((x) => typeof x === 'string')) {
      throw new Error(`topics[${idx}].targets must be a string array`);
    }
    return {
      name: t.name,
      phrases: t.phrases,
      posts: t.posts,
      targets: t.targets,
    };
  });
}

async function rereadDropped(tx: pg.PoolClient, kept: Verified[], now: Date): Promise<number> {
  if (kept.length === 0) return 0;

  const newAliases: AliasRow[] = kept.flatMap((topic) =>
    topic.phrases.map((alias) => ({ entity_id: topic.id, alias, mode: 'word_ci' as const })),
  );
  const match = buildMatcher(newAliases);
  const since = new Date(now.getTime() - REREAD_WINDOW_DAYS * DAY_MS);

  const { rows } = await tx.query<{ id: string; body: string; triage: 'in' | 'out' }>(
    `select id, body, triage
     from items
     where source_id = 'x'
       and coalesce(published_at, ingested_at) >= $1`,
    [since],
  );

  const rereadIds: string[] = [];
  const mentionItemIds: string[] = [];
  const mentionEntityIds: string[] = [];
  const mentionAliases: string[] = [];

  for (const row of rows) {
    const mentions = match(row.body);
    if (mentions.length === 0) continue;
    if (row.triage === 'out') rereadIds.push(row.id);
    for (const m of mentions) {
      mentionItemIds.push(row.id);
      mentionEntityIds.push(m.entity_id);
      mentionAliases.push(m.alias);
    }
  }

  if (mentionItemIds.length === 0) return 0;

  if (rereadIds.length > 0) {
    await tx.query(`update items set triage = 'in' where id = any($1::text[])`, [rereadIds]);
  }
  await tx.query(
    `insert into item_mentions (item_id, entity_id, alias)
     select * from unnest($1::text[], $2::text[], $3::text[])
     on conflict (item_id, entity_id) do nothing`,
    [mentionItemIds, mentionEntityIds, mentionAliases],
  );
  return rereadIds.length;
}

export async function topicsAgent(
  version: string = TOPICS_PROMPT,
  prompt?: Prompt,
): Promise<Agent<TopicsAgentInput, Proposal[], StoreResult>> {
  return {
    id: 'topics',
    model: 'sonnet',
    prompt: prompt ?? await loadPrompt('topics', version),
    schema: () => ({
      type: 'object',
      additionalProperties: false,
      required: ['topics'],
      properties: {
        topics: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'phrases', 'posts', 'targets'],
            properties: {
              name: { type: 'string', minLength: 1 },
              phrases: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6 },
              posts: { type: 'array', items: { type: 'integer', minimum: 1 } },
              targets: { type: 'array', items: { type: 'string' }, maxItems: 3 },
            },
          },
        },
      },
    }),
    message: ({ posts, handles, existingTopics, priceable, ctx }) => [
      `Minimum distinct authors: ${ctx.minAuthors}`,
      `Existing topics: ${existingTopics.length ? existingTopics.join(', ') : '(none)'}`,
      `Priceable targets: ${priceable.length ? priceable.join(', ') : '(none)'}`,
      'Posts:',
      ...posts.map((p) => `[${p.n}] @${handles.get(p.author_id) ?? p.author_id.replace(/^(?:p|x):/, '')}: ${p.text}`),
    ].join('\n'),
    trace: ({ posts, ctx }) => ({ posts: posts.length, min_authors: ctx.minAuthors }),
    parse: parseProposals,
    store: async (tx, callId, input, proposals) => {
      const capped = proposals.map((p) => ({ ...p, phrases: p.phrases.slice(0, MAX_PHRASES) }));
      const { kept, refused } = verifyProposals(capped, input.ctx);
      const created: Verified[] = [];
      const allRefused = [...refused];

      for (const topic of kept) {
        const slug = topicSlug(topic.name);
        const meta = {
          market: slug,
          targets: topic.targets,
          discovered: {
            at: input.now.toISOString(),
            call_id: callId,
            authors: topic.authors,
            posts: topic.items,
          },
          status: 'live',
        };
        const ins = await tx.query<{ id: string }>(
          `insert into entities (id, type, name, meta) values ($1, 'topic', $2, $3)
           on conflict (id) do nothing returning id`,
          [topic.id, topic.name, meta],
        );
        if (ins.rowCount === 0) {
          allRefused.push({ name: topic.name, reason: 'id taken' });
          continue;
        }
        await tx.query(
          `insert into entity_aliases (entity_id, alias, mode)
           select $1, alias, 'word_ci' from unnest($2::text[]) as alias`,
          [topic.id, topic.phrases],
        );
        created.push(topic);
      }

      if (allRefused.length > 0) {
        await tx.query('update llm_calls set dropped = $1 where id = $2', [
          allRefused.map((r) => `${r.name}: ${r.reason}`),
          callId,
        ]);
      }

      const reread = await rereadDropped(tx, created, input.now);
      return {
        proposed: proposals.length,
        created: created.map((t) => t.id),
        refused: allRefused,
        reread,
      };
    },
  };
}

export async function discoverOnce(
  db: Db,
  opts?: { run?: RunClaude; now?: Date },
): Promise<DiscoverResult> {
  const now = opts?.now ?? new Date();
  const input = await loadDiscoveryInput(db, now);
  const distinctAuthors = new Set(input.posts.map((p) => p.author_id)).size;
  if (input.posts.length === 0 || distinctAuthors < input.ctx.minAuthors) {
    return { proposed: 0, created: [], refused: [], reread: 0, cost_usd: 0 };
  }

  const agent = await topicsAgent();
  const r = await runAgent(db, agent, { kind: 'entity', id: 'topics' }, { ...input, now }, opts?.run);
  const cost_usd = r.meta.cost_usd ?? 0;
  if (r.error || !r.result) {
    console.log(`topics -> ERROR ${r.error ?? 'missing result'}`);
    return { proposed: 0, created: [], refused: [], reread: 0, cost_usd };
  }

  console.log(
    `topics -> ${r.result.created.length} created, ${r.result.refused.length} refused, ${r.result.reread} re-read`,
  );
  return { ...r.result, cost_usd };
}
