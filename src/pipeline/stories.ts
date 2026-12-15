import type pg from 'pg';
import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import { addEdge } from '../graph.ts';
import type { RunClaude } from '../llm.ts';
import { ARGUMENTS_PROMPT, X_PROMPT } from './arguments.ts';
import { SHORT_EPISODE_SQL } from './episodes.ts';
import { loadCard, MAX_ATTEMPTS, type ClaimCard } from './resolve.ts';
import { X_REARGUE_DAYS } from './run.ts';

export const STORY_PROMPT = 'v1';
const DEFAULT_SINCE_DAYS = 14;
const MAX_CANDIDATES = 20;
const MAX_MERGE_HOPS = 20;
const RETIRE_AFTER_MS = 72 * 3_600_000;
const MERGE_PROMPT = 'v1';
const MIN_SHARED = 2;
const MERGE_CLAIMS = 5;
const MAX_REOFFERS = 2;
const REOFFER_SHARED = 2;
const REOPEN_WITHIN = '7 days';

// Evidence of claim `c` from an episode built from a bare headline ('short') or from anything else ('full'): a claim merged with a headline re-report stays eligible on its full source.
const evidence = (kind: 'short' | 'full') => `
    select 1 from edges ev join spans sp on sp.id = ev.dst_id::bigint
    where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.src_id = c.id::text and ev.retracted_at is null
      and sp.episode_id ${kind === 'short' ? '' : 'not '}in (select id from short_episodes)`;

// Over alias `c`, a claims row, with the short_episodes CTE in scope. The first three are the skeptic rules of the design; the last keeps out claims read from a bare headline.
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
// Alias `m` is an in_story edge whose claim is still live: retracted and merged claims say nothing about a story.
const liveMember = (m: string) => `exists (select 1 from claims k where k.id = ${m}.src_id::bigint and k.status = 'live')`;

async function pendingStoryClaims(
  db: Db,
  since: Date,
  limit: number | null,
  skipStaleArgsMaxAgeDays: number | null = null,
): Promise<string[]> {
  const { rows } = await db.query(
    `-- Short episodes and each open story's entities, built once a pass: per span and per (claim, story) pair they ran ~100k subqueries.
     with short_episodes as materialized (select e.id from episodes e where ${SHORT_EPISODE_SQL('e.id')}),
     story_entities as materialized (
       select distinct s.id as story_id, s.created_at, a.dst_id as entity
       from stories s
       join edges m on m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null and ${liveMember('m')}
       join edges a on a.rel = 'about' and a.src_kind = 'claim' and a.src_id = m.src_id and a.retracted_at is null
       where s.status = 'open')
     select c.id::text from claims c
     left join lateral (
       select l.id, l.created_at, coalesce((l.output->>'none') = 'true', false) as none,
         (select count(*) from llm_calls n where n.step = 'story' and n.subject_kind = 'claim' and n.subject_id = c.id::text and n.prompt_version = $1
            and n.error is null and (n.output->>'none') = 'true') as nones
       from llm_calls l
       where l.step = 'story' and l.subject_kind = 'claim' and l.subject_id = c.id::text and l.prompt_version = $1 and l.error is null
       order by l.id desc limit 1) ok on true
     where c.status = 'live' and c.first_said_at >= $2 and ${ELIGIBLE_SQL}
       and not exists (select 1 from edges e where e.rel = 'in_story' and e.src_id = c.id::text and e.retracted_at is null)
       and ($7::int is null or not exists (
         -- Skip only claims filed by an outdated arguments prompt on an episode about to be re-argued;
         -- finalized claims and claims from other episodes flow into stories immediately.
         select 1 from llm_calls a
         join episodes ep on ep.id::text = a.subject_id
         where a.id = c.call_id and a.step = 'arguments' and a.subject_kind = 'episode'
           and exists (select 1 from spans sp where sp.episode_id = ep.id)
           and (
             (ep.kind = 'article' and a.prompt_version <> $8
               and ep.id not in (select id from short_episodes)
               and coalesce(ep.published_at, ep.created_at) > now() - make_interval(days => $7::int)
               and not exists (select 1 from llm_calls cur where cur.step = 'arguments' and cur.subject_kind = 'episode' and cur.subject_id = ep.id::text and cur.prompt_version = $8 and cur.error is null)
               and (select count(*) from llm_calls cur where cur.step = 'arguments' and cur.subject_kind = 'episode' and cur.subject_id = ep.id::text and cur.prompt_version = $8) < $3)
             or (ep.kind = 'x' and a.prompt_version <> $9
               and ep.created_at > now() - make_interval(days => ${X_REARGUE_DAYS})
               and not exists (select 1 from llm_calls cur where cur.step = 'arguments' and cur.subject_kind = 'episode' and cur.subject_id = ep.id::text and cur.prompt_version = $9 and cur.error is null)
               and (select count(*) from llm_calls cur where cur.step = 'arguments' and cur.subject_kind = 'episode' and cur.subject_id = ep.id::text and cur.prompt_version = $9) < $3))))
       and (select count(*) from llm_calls l where l.step = 'story' and l.subject_kind = 'claim' and l.subject_id = c.id::text
            and l.prompt_version = $1 and l.error is not null and l.id > coalesce(ok.id, 0)) < $3
       and (
         ok.id is null
         -- A claim answered none is asked again only a few times, and only when a later story shares several of its entities:
         -- one hub asset such as bitcoin is on most claims and would re-offer nearly all of them.
         or (ok.none and ok.nones <= $5 and exists (
           select 1 from story_entities se
           where se.created_at > ok.created_at and se.entity in (${about('c.id::text')})
           group by se.story_id having count(*) >= $6)))
     -- Claims never asked come first, so re-offers cannot starve today's claims; then oldest said first, so a story opens on its first claim.
     order by (ok.id is null) desc, c.first_said_at, c.id limit $4`,
    [STORY_PROMPT, since, MAX_ATTEMPTS, limit, MAX_REOFFERS, REOFFER_SHARED, skipStaleArgsMaxAgeDays, ARGUMENTS_PROMPT, X_PROMPT]);
  return rows.map((r) => r.id);
}

/** Up to 20 open or recently closed stories for a claim: most shared entities first, then shared events, then title similarity to the statement. */
export async function storyCandidates(db: Db, claimId: string): Promise<StoryCandidate[]> {
  const { rows } = await db.query(
    `with me as (select statement from claims where id = $1)
     select s.id::text, s.title,
       array(select k.statement from edges m join claims k on k.id::text = m.src_id
             where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null and k.status = 'live'
             order by k.first_said_at desc, k.id desc limit 3) as recent
     from stories s, me
     -- A story closed after a quiet spell stays on offer for a while, so its next claim reopens it instead of forking a new id.
     where s.status = 'open' or (s.status = 'closed' and s.last_claim_at > now() - interval '${REOPEN_WITHIN}')
     order by
       (select count(distinct a.dst_id) from edges m join edges a on a.rel = 'about' and a.src_kind = 'claim' and a.src_id = m.src_id and a.retracted_at is null
        where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null and ${liveMember('m')} and a.dst_id in (${about('$1::text')})) desc,
       (select count(distinct a.dst_id) from edges m join edges a on a.rel = 'refers_to' and a.src_kind = 'claim' and a.src_id = m.src_id and a.retracted_at is null
        where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null and ${liveMember('m')}
          and a.dst_id in (select dst_id from edges where rel = 'refers_to' and src_kind = 'claim' and src_id = $1::text and retracted_at is null)) desc,
       word_similarity(s.title, me.statement) desc, s.id
     limit ${MAX_CANDIDATES}`, [claimId]);
  return rows;
}

export async function storyAgent(version: string = STORY_PROMPT, prompt?: Prompt): Promise<Agent<StoryInput, StoryAnswer, Filed>> {
  return {
    id: 'story',
    model: 'haiku',
    thinking: false,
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
          `update stories set opened_at = least(opened_at, $2), last_claim_at = greatest(last_claim_at, $2), status = case when status = 'closed' then 'open' else status end where id = $1`,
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
  db: Db,
  { limit = null, run, since = new Date(Date.now() - DEFAULT_SINCE_DAYS * 86_400_000), skipStaleArgsMaxAgeDays = null }:
    { limit?: number | null; run?: RunClaude; since?: Date; skipStaleArgsMaxAgeDays?: number | null } = {},
): Promise<StoriesSummary> {
  const sum: StoriesSummary = { calls: 0, filed: 0, created: 0, none: 0, errors: 0, cost_usd: 0 };
  const ids = await pendingStoryClaims(db, since, limit, skipStaleArgsMaxAgeDays);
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

/** Folds `loser` into `survivor`: each loser claim moves to the survivor, one story per claim, and the loser stays behind as a pointer. Returns the claims moved. */
export async function mergeStories(tx: pg.PoolClient, survivorId: string, loserId: string, callId: string | null): Promise<number> {
  await tx.query(`select 1 from stories where id in ($1, $2) order by id for update`, [survivorId, loserId]);
  const moved = await tx.query(
    `update edges set retracted_at = now() where rel = 'in_story' and dst_kind = 'story' and dst_id = $1 and retracted_at is null returning src_id`, [loserId]);
  for (const r of moved.rows) {
    await addEdge(tx, { src_kind: 'claim', src_id: r.src_id, rel: 'in_story', dst_kind: 'story', dst_id: survivorId, call_id: callId, meta: { merged_from_story: loserId } });
  }
  await tx.query(
    `update stories s set opened_at = least(s.opened_at, l.opened_at), last_claim_at = greatest(s.last_claim_at, l.last_claim_at) from stories l where s.id = $1 and l.id = $2`, [survivorId, loserId]);
  await tx.query(`update stories set status = 'merged', merged_into = $2 where id = $1`, [loserId, survivorId]);
  return moved.rowCount ?? 0;
}

/** Closes open stories with no new claim for 72 hours. A later claim reopens one (see storyAgent). */
export async function retireStories(db: Db, now: Date = new Date()): Promise<number> {
  const r = await db.query(`update stories set status = 'closed' where status = 'open' and last_claim_at < $1`, [new Date(now.getTime() - RETIRE_AFTER_MS)]);
  return r.rowCount ?? 0;
}

type MergePair = { lo: StoryView; hi: StoryView };
type StoryView = { id: string; title: string; opened_at: Date; recent: string[] };
export type StoryMergeAnswer = { same: boolean; reason: string };

const storyView = async (db: Db, id: string): Promise<StoryView> => (await db.query(
  `select s.id::text, s.title, s.opened_at,
     array(select k.statement from edges m join claims k on k.id::text = m.src_id
           where m.rel = 'in_story' and m.dst_id = s.id::text and m.retracted_at is null and k.status = 'live'
           order by k.first_said_at desc, k.id desc limit ${MERGE_CLAIMS}) as recent
   from stories s where s.id = $1`, [id])).rows[0];

const storyEntities = (alias: string) => `select distinct ab.dst_id from edges mb join edges ab on ab.rel = 'about' and ab.src_kind = 'claim' and ab.src_id = mb.src_id and ab.retracted_at is null
  where mb.rel = 'in_story' and mb.dst_id = ${alias}.id::text and mb.retracted_at is null and ${liveMember('mb')}`;

async function pendingStoryPairs(db: Db, minShared: number): Promise<[string, string][]> {
  const { rows } = await db.query(
    `select a.id::text lo, b.id::text hi from stories a join stories b on b.id > a.id
     where a.status = 'open' and b.status = 'open'
       and (select count(*) from (${storyEntities('a')}) x join (${storyEntities('b')}) y on x.dst_id = y.dst_id) >= $1
       and not exists (select 1 from llm_calls l where l.step = 'story-merge' and l.subject_kind = 'pair' and l.subject_id = a.id || ':' || b.id and l.prompt_version = $3 and l.error is null)
       and (select count(*) from llm_calls l where l.step = 'story-merge' and l.subject_kind = 'pair' and l.subject_id = a.id || ':' || b.id and l.prompt_version = $3 and l.error is not null) < $2
     order by a.id, b.id`, [minShared, MAX_ATTEMPTS, MERGE_PROMPT]);
  return rows.map((r) => [r.lo, r.hi]);
}

export async function storyMergeAgent(version: string = MERGE_PROMPT): Promise<Agent<MergePair, StoryMergeAnswer, boolean>> {
  return {
    id: 'story-merge',
    model: 'haiku',
    thinking: false,
    prompt: await loadPrompt('story-merge', version),
    schema: () => ({
      type: 'object', additionalProperties: false, required: ['same', 'reason'],
      properties: { same: { type: 'boolean' }, reason: { type: 'string' } },
    }),
    message: ({ lo, hi }) => [['Story A', lo], ['Story B', hi]].flatMap(([label, s]) => {
      const v = s as StoryView;
      return [`${label}: ${v.title}`, ...v.recent.map((r) => `    ${r}`)];
    }).join('\n'),
    parse: (output) => {
      const o = output as { same?: unknown; reason?: unknown } | null;
      if (typeof o?.same !== 'boolean') throw new Error('answer must set same');
      return { same: o.same, reason: typeof o.reason === 'string' ? o.reason : '' };
    },
    store: async (tx, callId, { lo, hi }, answer) => {
      if (!answer.same) return false;
      const rows = (await tx.query(`select id::text, status, opened_at from stories where id in ($1, $2) order by id for update`, [lo.id, hi.id])).rows;
      if (rows.length !== 2 || rows.some((r) => r.status !== 'open')) {
        await tx.query('update llm_calls set dropped = $1 where id = $2', [['story no longer open'], callId]);
        return false;
      }
      const [a, b] = rows;
      const [survivor, loser] = b.opened_at < a.opened_at ? [b, a] : [a, b];
      await mergeStories(tx, survivor.id, loser.id, callId);
      return true;
    },
  };
}

export type StoryMergeSummary = { pairs: number; merged: number; calls: number; cost_usd: number };

/** Asks about each pair of open stories that share enough about-entities, once, and merges the ones the model calls the same situation. */
export async function storyMergeOnce(db: Db, { run, minShared = MIN_SHARED }: { run?: RunClaude; minShared?: number } = {}): Promise<StoryMergeSummary> {
  const sum: StoryMergeSummary = { pairs: 0, merged: 0, calls: 0, cost_usd: 0 };
  const pairs = await pendingStoryPairs(db, minShared);
  sum.pairs = pairs.length;
  const agent = pairs.length ? await storyMergeAgent() : null;
  for (const [lo, hi] of pairs) {
    // An earlier merge in this pass may have taken either story.
    const open = (await db.query(`select count(*)::int n from stories where id in ($1, $2) and status = 'open'`, [lo, hi])).rows[0].n;
    if (open !== 2) continue;
    const input = { lo: await storyView(db, lo), hi: await storyView(db, hi) };
    const r = await runAgent(db, agent!, { kind: 'pair', id: `${lo}:${hi}` }, input, run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.result) sum.merged++;
    console.log(`story-merge ${lo}:${hi} -> ${r.error ? `ERROR ${r.error}` : r.result ? 'merged' : 'kept apart'}`);
  }
  return sum;
}
