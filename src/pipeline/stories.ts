import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import { addEdge } from '../graph.ts';
import type { RunClaude } from '../llm.ts';
import { MIN_ARTICLE_CHARS } from './episodes.ts';
import { loadCard, MAX_ATTEMPTS, type ClaimCard } from './resolve.ts';

export const STORY_PROMPT = 'v1';
const DEFAULT_SINCE_DAYS = 14;
const MAX_CANDIDATES = 20;
const MAX_MERGE_HOPS = 20;

// Evidence of claim `c` from an item that is a bare headline ('short') or from anything else ('full'): a claim merged with a headline re-report stays eligible on its full source.
const evidence = (kind: 'short' | 'full') => `
    select 1 from edges ev join spans sp on sp.id::text = ev.dst_id
    where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.src_id = c.id::text and ev.retracted_at is null
      and ${kind === 'short' ? '' : 'not '}exists (
        select 1 from episode_items ei join items it on it.id = ei.item_id join sources so on so.id = it.source_id
        where ei.episode_id = sp.episode_id and so.kind in ('rss', 'coingecko') and length(coalesce(it.article_text, it.body)) < ${MIN_ARTICLE_CHARS})`;

// Over alias `c`, a claims row. The first three are the skeptic rules of the design; the last keeps out claims read from a bare headline.
export const ELIGIBLE_SQL = `(
  not (coalesce(c.target, '') in ('price', 'market-cap', 'volume') and c.certainty = 'certain' and c.prediction is null and c.condition is null)
  and not (coalesce(c.target, '') = 'flows' and c.certainty = 'certain' and coalesce(c.stance, 'neutral') = 'neutral'
           and not exists (select 1 from edges v where v.rel = 'voices' and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null))
  and not (c.certainty = 'certain' and c.prediction is null
           and c.statement ~* '(0x[0-9a-f]{4}|unknown (new )?(wallet|address)|anonymous wallet|whale wallet|\\ma (whale|hacker|trader)\\M|labeled address)')
  and (
    not exists (${evidence('short')})
    or exists (${evidence('full')})
  )
)`;

export type StoryCandidate = { id: string; title: string; recent: string[] };
export type StoryAnswer = { story_id: string } | { new_title: string } | { none: true };
type StoryInput = { claim: ClaimCard; candidates: StoryCandidate[] };
type Filed = { story_id: string | null; created: boolean; none: boolean };

const about = (alias: string) => `select dst_id from edges where rel = 'about' and src_kind = 'claim' and src_id = ${alias} and retracted_at is null`;

async function pendingStoryClaims(db: Db, since: Date, limit: number | null): Promise<string[]> {
  const { rows } = await db.query(
    `select c.id::text from claims c
     left join lateral (
       select l.id, l.created_at, coalesce((l.output->>'none') = 'true', false) as none from llm_calls l
       where l.step = 'story' and l.subject_kind = 'claim' and l.subject_id = c.id::text and l.prompt_version = $1 and l.error is null
       order by l.id desc limit 1) ok on true
     where c.status = 'live' and c.first_said_at >= $2 and ${ELIGIBLE_SQL}
       and not exists (select 1 from edges e where e.rel = 'in_story' and e.src_id = c.id::text and e.retracted_at is null)
       and (select count(*) from llm_calls l where l.step = 'story' and l.subject_kind = 'claim' and l.subject_id = c.id::text
            and l.prompt_version = $1 and l.error is not null and l.id > coalesce(ok.id, 0)) < $3
       and (
         ok.id is null
         or (ok.none and exists (
           select 1 from stories s
           where s.status = 'open' and s.created_at > ok.created_at
             and exists (select 1 from edges m join edges a on a.rel = 'about' and a.src_kind = 'claim' and a.src_id = m.src_id and a.retracted_at is null
                         where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null
                           and a.dst_id in (${about('c.id::text')})))))
     order by c.id limit $4`, [STORY_PROMPT, since, MAX_ATTEMPTS, limit]);
  return rows.map((r) => r.id);
}

/** Up to 20 open stories for a claim: most shared entities first, then shared events, then title similarity to the statement. */
export async function storyCandidates(db: Db, claimId: string): Promise<StoryCandidate[]> {
  const { rows } = await db.query(
    `with me as (select statement from claims where id = $1)
     select s.id::text, s.title,
       array(select k.statement from edges m join claims k on k.id::text = m.src_id
             where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null order by k.first_said_at desc, k.id desc limit 3) as recent
     from stories s, me
     where s.status = 'open'
     order by
       (select count(distinct a.dst_id) from edges m join edges a on a.rel = 'about' and a.src_kind = 'claim' and a.src_id = m.src_id and a.retracted_at is null
        where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null and a.dst_id in (${about('$1::text')})) desc,
       (select count(distinct a.dst_id) from edges m join edges a on a.rel = 'refers_to' and a.src_kind = 'claim' and a.src_id = m.src_id and a.retracted_at is null
        where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null
          and a.dst_id in (select dst_id from edges where rel = 'refers_to' and src_kind = 'claim' and src_id = $1::text and retracted_at is null)) desc,
       word_similarity(s.title, me.statement) desc, s.id
     limit ${MAX_CANDIDATES}`, [claimId]);
  return rows;
}

export async function storyAgent(version: string = STORY_PROMPT, prompt?: Prompt): Promise<Agent<StoryInput, StoryAnswer, Filed>> {
  return {
    id: 'story',
    model: 'haiku',
    prompt: prompt ?? await loadPrompt('story', version),
    schema: () => ({
      type: 'object', additionalProperties: false, required: ['story_id', 'new_title', 'none'],
      properties: {
        story_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        new_title: { anyOf: [{ type: 'string', minLength: 1, maxLength: 80 }, { type: 'null' }] },
        none: { type: 'boolean' },
      },
    }),
    message: ({ claim: c, candidates }) => [
      `Claim ${c.id}, first said ${c.first_said_at.toISOString()}`,
      `Statement: ${c.statement}`,
      `Evidence: ${c.evidence.map((e) => `${e.speaker_name ?? 'unattributed'}: "${e.quote}"`).join(' | ') || 'none'}`,
      `Entities: ${c.entities.join(', ')}`,
      'Open stories:',
      ...(candidates.length ? candidates.flatMap((s) => [`- ${s.id} | ${s.title}`, ...s.recent.map((r) => `    ${r}`)]) : ['(none)']),
    ].join('\n'),
    parse: (output) => {
      const o = output as { story_id?: unknown; new_title?: unknown; none?: unknown } | null;
      const storyId = typeof o?.story_id === 'string' && o.story_id ? o.story_id : null;
      const title = typeof o?.new_title === 'string' && o.new_title.trim() ? o.new_title.trim() : null;
      const none = o?.none === true;
      if (Number(storyId !== null) + Number(title !== null) + Number(none) !== 1) throw new Error('answer must set exactly one of story_id, new_title, none');
      return storyId !== null ? { story_id: storyId } : title !== null ? { new_title: title } : { none: true };
    },
    store: async (tx, callId, { claim, candidates }, answer) => {
      const drop = async (reason: string): Promise<Filed> => {
        await tx.query('update llm_calls set dropped = $1 where id = $2', [[reason], callId]);
        return { story_id: null, created: false, none: false };
      };
      if ('none' in answer) return { story_id: null, created: false, none: true };
      const live = await tx.query(`select 1 from claims where id = $1 and status = 'live' for update`, [claim.id]);
      if (!live.rowCount) return drop(`claim ${claim.id} no longer live`);
      if ((await tx.query(`select 1 from edges where rel = 'in_story' and src_id = $1 and retracted_at is null`, [claim.id])).rowCount) return drop(`claim ${claim.id} already in a story`);
      let id: string, created = false;
      if ('story_id' in answer) {
        if (!candidates.some((s) => s.id === answer.story_id)) return drop(`story ${answer.story_id} not a candidate`);
        id = answer.story_id;
        for (let hop = 0; ; hop++) {
          const s = (await tx.query(`select status, merged_into::text from stories where id = $1 for update`, [id])).rows[0];
          if (s.status !== 'merged') break;
          if (hop >= MAX_MERGE_HOPS) throw new Error(`story ${answer.story_id}: merge chain too long`);
          id = s.merged_into;
        }
        await tx.query(
          `update stories set last_claim_at = greatest(last_claim_at, $2), status = case when status = 'closed' then 'open' else status end where id = $1`,
          [id, claim.first_said_at]);
      } else {
        id = (await tx.query(
          `insert into stories (title, opened_at, last_claim_at, call_id) values ($1, $2, $2, $3) returning id::text`,
          [answer.new_title, claim.first_said_at, callId])).rows[0].id;
        created = true;
      }
      await addEdge(tx, { src_kind: 'claim', src_id: claim.id, rel: 'in_story', dst_kind: 'story', dst_id: id, call_id: callId });
      return { story_id: id, created, none: false };
    },
  };
}

export type StoriesSummary = { calls: number; filed: number; created: number; none: number; errors: number; cost_usd: number };

/** Files each pending eligible claim into a story, one call at a time so a story opened by one claim is offered to the next. */
export async function storiesOnce(
  db: Db, { limit = null, run, since = new Date(Date.now() - DEFAULT_SINCE_DAYS * 86_400_000) }: { limit?: number | null; run?: RunClaude; since?: Date } = {},
): Promise<StoriesSummary> {
  const sum: StoriesSummary = { calls: 0, filed: 0, created: 0, none: 0, errors: 0, cost_usd: 0 };
  const ids = await pendingStoryClaims(db, since, limit);
  const agent = ids.length ? await storyAgent() : null;
  for (const id of ids) {
    const claim = await loadCard(db, id);
    if (!claim) continue;
    const input = { claim, candidates: await storyCandidates(db, id) };
    const r = await runAgent(db, agent!, { kind: 'claim', id }, input, run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) sum.errors++;
    if (r.result?.story_id) sum.filed++;
    if (r.result?.created) sum.created++;
    if (r.result?.none) sum.none++;
    console.log(`story claim ${id} -> ${r.error ? `ERROR ${r.error}` : r.result!.none ? 'none' : r.result!.story_id ? `${r.result!.created ? 'new ' : ''}story ${r.result!.story_id}` : 'dropped'}`);
  }
  return sum;
}
