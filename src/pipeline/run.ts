import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import { addEdge } from '../graph.ts';
import type { RunClaude } from '../llm.ts';
import { ARGUMENTS_PROMPT, argumentsMessage, argumentsSchema, parseArguments, type ArgumentsDraft, type EpisodeInput } from './arguments.ts';
import { buildArticleEpisodes } from './episodes.ts';
import { insertClaim, mergeArguments } from './merge.ts';

type Filed = { filed: number; links: number; dropped: string[] };

export async function argumentsAgent(version: string = ARGUMENTS_PROMPT, prompt?: Prompt): Promise<Agent<EpisodeInput, ArgumentsDraft, Filed>> {
  return {
    id: 'arguments',
    prompt: prompt ?? await loadPrompt('arguments', version),
    schema: argumentsSchema,
    message: argumentsMessage,
    parse: parseArguments,
    store: async (tx, callId, input, draft) => {
      const { claims, links, dropped } = mergeArguments(draft, input);
      // A new prompt version re-reads the episode; its claims replace the earlier calls' (edges stay as history).
      await tx.query(
        `update claims set status = 'retracted'
         where status = 'live' and call_id in (
           select id from llm_calls where step = 'arguments' and subject_kind = 'episode' and subject_id = $1 and error is null and id <> $2)`,
        [input.episode.id, callId]);
      await tx.query('update llm_calls set dropped = $1 where id = $2', [dropped, callId]);
      const ids = new Map<string, string>();
      for (const c of claims) ids.set(c.key, await insertClaim(tx, c, callId));
      for (const l of links) {
        await addEdge(tx, { src_kind: 'claim', src_id: ids.get(l.from)!, rel: l.rel, dst_kind: 'claim', dst_id: ids.get(l.to)!, call_id: callId });
      }
      return { filed: claims.length, links: links.length, dropped };
    },
  };
}

export const MAX_ATTEMPTS = 3;

export async function loadEpisodeInput(db: Db, episodeId: string): Promise<EpisodeInput> {
  const { rows: [episode] } = await db.query(
    `select e.id::text, e.source_id, e.kind, e.title, e.url, coalesce(e.published_at, e.created_at) as published_at from episodes e where e.id = $1`, [episodeId]);
  if (!episode) throw new Error(`episode ${episodeId} not found`);
  const spans = (await db.query('select id::text, ord, text, char_start, char_end, said_at from spans where episode_id = $1 order by ord', [episodeId])).rows;
  const candidates = (await db.query(
    `select e.id, e.name, e.type from entities e where e.id in (
       select m.entity_id from span_mentions m join spans s on s.id = m.span_id where s.episode_id = $1
       union
       select im.entity_id from item_mentions im join episode_items ei on ei.item_id = im.item_id where ei.episode_id = $1)
     order by e.id`, [episodeId])).rows;
  return { episode, spans, candidates };
}

async function pendingEpisodes(db: Db, version: string, limit: number | null): Promise<EpisodeInput[]> {
  const { rows } = await db.query(
    `select e.id::text
     from episodes e
     where e.kind = 'article' and exists (select 1 from spans s where s.episode_id = e.id)
       and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.prompt_version = $1 and c.error is null)
       and (select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.prompt_version = $1) < $2
     order by e.id
     limit $3`, [version, MAX_ATTEMPTS, limit]);
  const out: EpisodeInput[] = [];
  for (const { id } of rows) out.push(await loadEpisodeInput(db, id));
  return out;
}

export type PipelineSummary = { episodes: number; calls: number; errors: number; filed: number; dropped: number; cost_usd: number };

export async function pipelineOnce(
  db: Db, { limit = null, run, version = ARGUMENTS_PROMPT, prompt }: { limit?: number | null; run?: RunClaude; version?: string; prompt?: Prompt } = {},
): Promise<PipelineSummary> {
  const built = await buildArticleEpisodes(db, { limit });
  const sum: PipelineSummary = { episodes: built.episodes, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 };
  const agent = await argumentsAgent(version, prompt);
  for (const input of await pendingEpisodes(db, version, limit)) {
    const r = await runAgent(db, agent, { kind: 'episode', id: input.episode.id }, input, run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) sum.errors++;
    sum.filed += r.result?.filed ?? 0;
    sum.dropped += r.result?.dropped.length ?? 0;
    const outcome = r.error ? `ERROR ${r.error}` : `${r.result!.filed} filed${r.result!.dropped.length ? `, dropped: ${r.result!.dropped.join('; ')}` : ''}`;
    console.log(`pipeline ${input.episode.source_id} ${input.episode.title.slice(0, 70)} -> ${outcome}`);
  }
  return sum;
}
