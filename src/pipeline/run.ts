import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import { gateUntriaged } from '../gate.ts';
import { addEdge } from '../graph.ts';
import { fetchArticleText, type Page } from '../images.ts';
import type { EntityId } from '../claim.ts';
import type { RunClaude } from '../llm.ts';
import { TRADABLE_SQL, loadAliases } from '../registry.ts';
import { buildMatcher, type Matcher } from '../triage.ts';
import { STANCE_COINGECKO_TOOLS, verifyOrgTradableViaCoinGecko, type TradableCheck } from '../tradable.ts';
import { ARGUMENTS_PROMPT, STREAM_PROMPT, VIDEO_PROMPT, X_PROMPT, argumentsMessage, argumentsSchema, parseArguments, type ArgumentsDraft, type EpisodeInput } from './arguments.ts';
import { eachConcurrent } from './concurrent.ts';
import { SHORT_EPISODE_SQL, buildArticleEpisodes } from './episodes.ts';
import { insertClaim, mergeArguments } from './merge.ts';
import { MEMORY_CONTEXT, assembleContext, contextTrace, lessonAgent } from './memory.ts';
import { createAgentEntities, qualifyNewKeys, rewriteNew } from './new-entities.ts';
import { labelVideoTurns, noiseOnce, type NoiseSummary } from './noise.ts';
import { assignSpeakers } from './speaker.ts';
import { adoptCards } from './cards.ts';
import { matchVoices, storeVoiceprints } from './voiceprints.ts';
import { FINAL_SQL, buildStreamEpisodes } from './streams.ts';
import { discoverOnce } from '../topics/discover.ts';
import { buildXEpisodes } from '../x/episodes.ts';
import { promoteAuthors } from '../x/promote.ts';

type Filed = { filed: number; links: number; dropped: string[] };

export async function argumentsAgent(
  version: string = ARGUMENTS_PROMPT, prompt?: Prompt,
  opts?: { verifyTradable?: (org: { id: string; name: string }) => Promise<TradableCheck>; enableCoinGeckoTools?: boolean },
): Promise<Agent<EpisodeInput, ArgumentsDraft, Filed>> {
  const useCgTools = (input: EpisodeInput) =>
    (opts?.enableCoinGeckoTools ?? Boolean(process.env.COINGECKO_API_KEY)) && input.candidates.some((c) => c.type === 'org' && !c.tradable);
  const verify = opts?.verifyTradable ?? (process.env.COINGECKO_API_KEY ? verifyOrgTradableViaCoinGecko : undefined);
  return {
    id: 'arguments',
    prompt: prompt ?? await loadPrompt('arguments', version),
    schema: argumentsSchema,
    message: argumentsMessage,
    parse: parseArguments,
    trace: (input) => (input.context ? contextTrace(input.context) : null),
    tools: (input) => (useCgTools(input) ? STANCE_COINGECKO_TOOLS : []),
    maxToolTurns: 4,
    store: async (tx, callId, input, original) => {
      // A proposal named by its bare key is still that proposal.
      let draft = qualifyNewKeys(original, new Set(input.candidates.map((c) => c.id)));
      // The model's own CoinGecko lookups are advice: an org's stance stands only once the verifier finds its listing,
      // which is saved on the entity so later calls see it as tradable.
      const referenced = new Set(draft.claims.flatMap((c) => [...c.about, c.stance?.entity_id, ...c.evidence.map((e) => e.speaker.entity_id)]));
      const made = await createAgentEntities(tx, (draft.new_entities ?? []).filter((n) => referenced.has(`new:${n.key}`)), callId);
      if (made.size) draft = rewriteNew(draft, made);
      let candidates = input.candidates;
      const have = new Set(candidates.map((c) => c.id));
      const added = [...new Set(made.values())].filter((id) => !have.has(id));
      if (added.length) {
        candidates = [...candidates, ...(await tx.query(
          `select e.id, e.name, e.type, ${TRADABLE_SQL} as tradable from entities e where e.id = any($1) order by e.id`, [added])).rows];
      }
      const unverified = new Map(candidates.filter((c) => c.type === 'org' && !c.tradable).map((c) => [c.id, c.name]));
      const named = new Set(draft.claims.map((c) => c.stance?.entity_id).filter((id): id is EntityId => id !== undefined && unverified.has(id)));
      if (verify && named.size) {
        const verified = new Set<string>();
        for (const id of named) {
          const check = await verify({ id, name: unverified.get(id)! });
          if (!check?.us_ticker && !check?.coingecko_stock_id) continue;
          await tx.query('update entities set meta = meta || $2::jsonb where id = $1', [id, JSON.stringify(check)]);
          verified.add(id);
        }
        candidates = candidates.map((c) => (verified.has(c.id) ? { ...c, tradable: true } : c));
      }
      const { claims, links, dropped } = mergeArguments(draft, { ...input, candidates });
      // A new prompt version re-reads the subject (an article episode or a stream window); its claims replace the
      // earlier calls' on that subject (edges stay as history).
      await tx.query(
        `update claims set status = 'retracted'
         where status = 'live' and call_id in (
           select c.id from llm_calls c join llm_calls me on me.id = $1
           where c.step = 'arguments' and c.subject_kind = me.subject_kind and c.subject_id = me.subject_id and c.error is null and c.id <> me.id)`,
        [callId]);
      await tx.query('update llm_calls set dropped = $1 where id = $2', [dropped, callId]);
      const ids = new Map<string, string>();
      for (const c of claims) ids.set(c.key, await insertClaim(tx, c, callId));
      for (const l of links) {
        // An end that is not a key of this answer is a claim an earlier window filed, named "e" and its id (mergeArguments checked it).
        const claimId = (key: string) => ids.get(key) ?? key.slice(1);
        await addEdge(tx, { src_kind: 'claim', src_id: claimId(l.from), rel: l.rel, dst_kind: 'claim', dst_id: claimId(l.to), call_id: callId });
      }
      return { filed: claims.length, links: links.length, dropped };
    },
  };
}

export const MAX_ATTEMPTS = 3;
// An error of the account, not of the subject: no credit, a login that expired, a rate limit, an API that is down. The
// subject would have failed whatever it held, so such a call does not count towards its MAX_ATTEMPTS, and the pass stops
// arguing at the first one: every call after it would fail the same way. (A Postgres and a JavaScript regex, no flags.)
export const ACCOUNT_ERROR = '[Cc]redit balance|[Ff]ailed to authenticate|[Rr]ate.?limit|[Oo]verloaded|HTTP (401|403|429|5[0-9][0-9])';
export const isAccountError = (error: string | null | undefined): boolean => !!error && new RegExp(ACCOUNT_ERROR).test(error);
// Over an llm_calls row aliased `c`: the call counts as an attempt on its subject.
const ATTEMPT_SQL = `(c.error is null or c.error !~ '${ACCOUNT_ERROR}')`;
export const DEFAULT_X_ARGUE_PER_PASS: number | null = null;
export const X_REARGUE_DAYS = 14;

export function xArguePerPass(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.FIBER_X_ARGUE_PER_PASS?.trim();
  if (!raw) return DEFAULT_X_ARGUE_PER_PASS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`FIBER_X_ARGUE_PER_PASS must be an integer >= 0, got ${env.FIBER_X_ARGUE_PER_PASS}`);
  return n;
}

// The mentioned entities (`ids`, one column of entity ids) and, for a company org, its Solana xStock: a bare company
// name finds only the org, and a price prediction needs an asset to price.
const candidatesSql = (ids: string) => `with ids as (${ids})
     select e.id, e.name, e.type, ${TRADABLE_SQL} as tradable from entities e
     where (e.id in (select * from ids)
        or (e.type = 'asset' and e.meta->>'coingecko_id' in (
          select o.meta->>'coingecko_stock_id' from entities o where o.type = 'org' and o.id in (select * from ids))))
       and coalesce(e.meta->>'status', 'live') <> 'retracted'
     order by e.id`;

export async function loadEpisodeInput(db: Db, episodeId: string): Promise<EpisodeInput> {
  const { rows: [episode] } = await db.query(
    `select e.id::text, e.source_id, e.kind, e.title, e.url, coalesce(e.published_at, e.created_at) as published_at from episodes e where e.id = $1`, [episodeId]);
  if (!episode) throw new Error(`episode ${episodeId} not found`);
  // A span marked as noise (by a person or the clean agent) is left out of what is argued.
  const spans = (await db.query(
    `select id::text, ord, text, char_start, char_end, said_at, person_id from spans where episode_id = $1 and (noise is null or noise = 'conversation') order by ord`, [episodeId])).rows;
  const author = episode.source_id === 'x'
    ? (await db.query(
        `select p.id, p.name from entities p
         where p.id = coalesce(
           (select s.person_id from spans s where s.episode_id = $1 and s.person_id is not null order by s.ord limit 1),
           (select i.author_id from episode_items ei join items i on i.id = ei.item_id where ei.episode_id = $1 and i.author_id is not null limit 1)
         )`, [episodeId])).rows[0] ?? null
    : null;
  const candidates = (await db.query(candidatesSql(`
       select m.entity_id from span_mentions m join spans s on s.id = m.span_id where s.episode_id = $1
       union
       select im.entity_id from item_mentions im join episode_items ei on ei.item_id = im.item_id where ei.episode_id = $1
       union
       select s.person_id from spans s where s.episode_id = $1 and s.person_id is not null`), [episodeId])).rows;
  return { episode: { ...episode, ...(author ? { author } : {}) }, spans, candidates };
}

// Episodes not yet argued at their prompt version ($1). Articles enforce maxAgeDays ($3); X post episodes (kind = 'x')
// skip the age cutoff on their first read, and on a prompt-version change only re-argue episodes created in the last X_REARGUE_DAYS.
// An episode built from a bare headline is never argued again: a new prompt version must not re-extract what the spec says not to extract.
const pendingEpisodesSql = (scope: 'article' | 'x') => `
     from episodes e
     where e.kind = '${scope}' and exists (select 1 from spans s where s.episode_id = e.id)
       ${scope === 'article' ? `and not ${SHORT_EPISODE_SQL('e.id')}` : ''}
       and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.prompt_version = $1 and c.error is null)
       and (select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.prompt_version = $1 and ${ATTEMPT_SQL}) < $2
       ${scope === 'article'
         ? `and ($3::int is null or coalesce(e.published_at, e.created_at) > now() - make_interval(days => $3::int))`
         : `and (e.created_at > now() - make_interval(days => ${X_REARGUE_DAYS}) or not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.prompt_version like 'x-%' and c.error is null))`}`;

export async function pendingEpisodeCount(db: Db, version: string, maxAgeDays: number | null, scope?: 'article' | 'x'): Promise<number> {
  const count = async (s: 'article' | 'x') => (await db.query(
    `select count(*)::int n ${pendingEpisodesSql(s)}`,
    s === 'article' ? [version, MAX_ATTEMPTS, maxAgeDays] : [X_PROMPT, MAX_ATTEMPTS],
  )).rows[0].n as number;
  if (scope) return count(scope);
  return (await count('article')) + (await count('x'));
}

async function pendingEpisodes(db: Db, version: string, limit: number | null, maxAgeDays: number | null, scope: 'article' | 'x' = 'article'): Promise<EpisodeInput[]> {
  const { rows } = await db.query(
    `select e.id::text ${pendingEpisodesSql(scope)}
     -- Newest first: with a backlog, today's news must not wait behind weeks-old articles.
     order by e.id desc
     limit ${scope === 'article' ? '$4' : '$3'}`,
    scope === 'article' ? [version, MAX_ATTEMPTS, maxAgeDays, limit] : [X_PROMPT, MAX_ATTEMPTS, limit]);
  const out: EpisodeInput[] = [];
  for (const { id } of rows) out.push(await loadEpisodeInput(db, id));
  return out;
}

export const WINDOW_S = 180;
// How many of a video's most mentioned entities every one of its windows sees as candidates.
export const EPISODE_CANDIDATES = 30;

// A stream window is the conversation turns of one episode whose t0 falls in one WINDOW_S bucket. It is ready when
// none of its turns still waits for a noise label (a turn that gave up after 3 noise calls does not hold it back),
// and either a later turn exists, so every turn starting in it has closed, or the session is final.
const REREAD_SQL = `
       -- A window an older video prompt read is read at this version only when a re-read of its video was asked for
       -- (requestReread): a new version alone starts nothing. A window never read needs no asking.
       and (not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'window' and c.subject_id = e.id || ':' || b.bucket and c.prompt_version like 'video-%' and c.prompt_version <> $2 and c.error is null)
            or exists (select 1 from videos v where v.session_id::text = e.stream_session_id and v.reread_version = $2))`;

/** Asks for the fetched videos named (or all of them) to be read again at today's video prompt. Answers the ids taken. */
export async function requestReread(db: Db, videoIds: string[] | 'all'): Promise<string[]> {
  const { rows } = await db.query(
    `update videos set reread_version = $1
     where status = 'fetched' and session_id is not null and ($2::text[] is null or video_id = any($2)) returning video_id`,
    [VIDEO_PROMPT, videoIds === 'all' ? null : videoIds]);
  return rows.map((r) => r.video_id).sort();
}

// scope 'video' is the windows of fetched YouTube videos, argued with VIDEO_PROMPT; 'live' is every other stream.
export async function pendingWindows(db: Db, limit: number | null, scope: 'live' | 'video' = 'live'): Promise<(EpisodeInput & { windowId: string })[]> {
  const { rows } = await db.query(
    `select e.id, e.source_id, e.kind, e.title, e.url, b.bucket, e.id || ':' || b.bucket as window_id
     from episodes e join stream_sessions s on s.id::text = e.stream_session_id
     -- labelled_at: when the window's newest conversation turn got its label. A turn that lands in a window after the
     -- window was argued (a speech backlog pulled late) makes it pending again; the new call retracts the old claims.
     cross join lateral (
       -- A video turn is conversation without a noise call, so its window has no label time to wait for.
       select floor(sp.t0 / $1)::int as bucket, coalesce(max(n.created_at), '-infinity'::timestamptz) as labelled_at
       from spans sp left join llm_calls n on n.id = sp.noise_call_id
       where sp.episode_id = e.id and sp.noise = 'conversation' group by 1) b
     where e.kind = 'stream'
       and e.stream_session_id ${scope === 'video' ? '' : 'not '}in (select session_id::text from videos where session_id is not null)
       -- A video session that is no longer its video's (the video was run again) is never argued, as live or as video.
       ${scope === 'video' ? '' : `and s.kind <> 'video'`}
       and not exists (
         select 1 from spans sp where sp.episode_id = e.id and floor(sp.t0 / $1) = b.bucket and sp.noise is null
           and (select count(*) from llm_calls c where c.step = 'noise' and c.subject_kind = 'span' and c.subject_id = sp.id::text) < $3)
       and (exists (select 1 from spans sp where sp.episode_id = e.id and sp.t0 >= (b.bucket + 1) * $1) or ${FINAL_SQL})
       and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'window' and c.subject_id = e.id || ':' || b.bucket and c.prompt_version = $2 and c.error is null and c.created_at >= b.labelled_at)
       and (select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'window' and c.subject_id = e.id || ':' || b.bucket and c.prompt_version = $2 and c.created_at >= b.labelled_at and ${ATTEMPT_SQL}) < $3
       ${scope === 'video' ? REREAD_SQL : ''}
     order by e.id, b.bucket
     limit $4`, [WINDOW_S, scope === 'video' ? VIDEO_PROMPT : STREAM_PROMPT, MAX_ATTEMPTS, limit]);
  const out: (EpisodeInput & { windowId: string })[] = [];
  for (const w of rows) out.push(await loadWindowInput(db, String(w.id), w.bucket));
  return out;
}

// The conversation turns of one stream window, with their speakers and the entities they mention.
// How many claims of earlier windows a video window is shown.
export const EARLIER_CLAIMS = 80;

export async function loadWindowInput(db: Db, episodeId: string, bucket: number, match?: Matcher): Promise<EpisodeInput & { windowId: string }> {
  const { rows: [w] } = await db.query('select id::text, source_id, kind, title, url from episodes where id = $1', [episodeId]);
  if (!w) throw new Error(`episode ${episodeId} not found`);
  // A fetched video: its window may propose new entities and is read with the whole talk's entities in view.
  const video = (await db.query(
    `select v.description from videos v join episodes e on e.stream_session_id = v.session_id::text where e.id = $1`, [episodeId])).rows[0] ?? null;
  const spans = (await db.query(
    `select sp.id::text, sp.ord, sp.text, sp.char_start, sp.char_end, sp.said_at, sp.voice_label, sp.person_id,
            case when ss.name is null then null when ss.role is null then ss.name else ss.name || ', ' || ss.role end as speaker
     from spans sp join episodes e on e.id = sp.episode_id
     left join stream_speakers ss on ss.session_id::text = e.stream_session_id and ss.label = sp.voice_label and ss.retracted_at is null
     where sp.episode_id = $1 and floor(sp.t0 / $2) = $3 and sp.noise = 'conversation'
     order by sp.ord`, [episodeId, WINDOW_S, bucket])).rows;
  if (!spans.length) throw new Error(`window ${episodeId}:${bucket} has no conversation turns`);
  // The speaker a video's title names, resolved when the video was fetched.
  const titleSpeaker = (await db.query(
    `select p.id, p.name from videos v join episodes e on e.stream_session_id = v.session_id::text join entities p on p.id = v.speaker_id where e.id = $1`, [episodeId])).rows[0] ?? null;
  // A video's title and description name what it is about ("SOL, ZEC and Privacy") in the publisher's spelling, where the
  // speech-to-text may write it apart ("z cash") and no turn matches: those entities are candidates of every window.
  const titled = video
    ? [...new Set((match ?? buildMatcher(await loadAliases(db)))(`${w.title}\n${video.description ?? ''}`).map((m) => m.entity_id))]
    : [];
  const candidates = (await db.query(candidatesSql(`
       select m.entity_id from span_mentions m where m.span_id = any($1::bigint[])
       union
       select sp.person_id from spans sp where sp.id = any($1::bigint[]) and sp.person_id is not null
       union
       select $2::text where $2::text is not null
       union
       select unnest($4::text[])
       -- For a video ($3 is its episode): what the whole talk is about, not only these three minutes. A talk names its
       -- subject once and then says "we" and "it", so a window sees the talk's most mentioned entities, its speakers,
       -- and every entity an earlier window's claims are about (which is how a proposed entity reaches the next window).
       union
       select entity_id from (
         select m.entity_id, count(*) as n from span_mentions m join spans s on s.id = m.span_id
         where s.episode_id::text = $3 group by 1 order by n desc, 1 limit ${EPISODE_CANDIDATES}) top
       union
       select sp.person_id from spans sp where sp.episode_id::text = $3 and sp.person_id is not null
       union
       select ab.dst_id from edges ab join claims c on c.id::text = ab.src_id and c.status = 'live'
         join llm_calls l on l.id = c.call_id and l.step = 'arguments' and l.subject_kind = 'window'
       where ab.rel = 'about' and ab.src_kind = 'claim' and ab.dst_kind = 'entity' and ab.retracted_at is null
         and split_part(l.subject_id, ':', 1) = $3`), [spans.map((sp) => sp.id), titleSpeaker?.id ?? null, video ? episodeId : null, titled])).rows;
  // What the windows before this one hold: their claims, so a rebuttal or a reason can link to a claim made minutes earlier
  // and nothing is filed twice, and their last turn, so a sentence the window cut in half can be read whole.
  const earlier = video ? {
    claims: (await db.query(
      `select c.id::text, c.statement from claims c join llm_calls l on l.id = c.call_id
       where c.status = 'live' and l.step = 'arguments' and l.subject_kind = 'window'
         and split_part(l.subject_id, ':', 1) = $1 and split_part(l.subject_id, ':', 2)::int < $2
       order by c.id desc limit ${EARLIER_CLAIMS}`, [episodeId, bucket])).rows.reverse(),
    turn: (await db.query(
      `select sp.ord, sp.text, sp.voice_label, sp.person_id,
              case when ss.name is null then null when ss.role is null then ss.name else ss.name || ', ' || ss.role end as speaker
       from spans sp join episodes e on e.id = sp.episode_id
       left join stream_speakers ss on ss.session_id::text = e.stream_session_id and ss.label = sp.voice_label and ss.retracted_at is null
       where sp.episode_id = $1 and floor(sp.t0 / $2) < $3 and sp.noise = 'conversation'
       order by sp.ord desc limit 1`, [episodeId, WINDOW_S, bucket])).rows[0] ?? null,
  } : null;
  return {
    episode: { ...w, published_at: spans[0].said_at, ...(titleSpeaker ? { title_speaker: titleSpeaker } : {}), ...(video ? { video: true, description: video.description } : {}) },
    spans, candidates, windowId: `${episodeId}:${bucket}`,
    ...(earlier && (earlier.claims.length || earlier.turn) ? { earlier } : {}),
  };
}

type Argued = { error: string | null; filed: number; dropped: string[]; cost_usd: number };

// One arguments call on one subject, with working-memory context assembled just before it, so it sees what earlier calls in this run filed.
async function argue(db: Db, agent: Agent<EpisodeInput, ArgumentsDraft, Filed>, subject: { kind: 'episode' | 'window'; id: string }, input: EpisodeInput,
  run: RunClaude | undefined, context: boolean): Promise<Argued> {
  // The monitor reads this line to show which subject is being argued right now.
  console.log(`pipeline working ${subject.kind} ${subject.id} ${input.episode.source_id} ${subject.kind === 'window' ? `window ${subject.id}` : input.episode.title.slice(0, 70)}`);
  if (context) input.context = await assembleContext(db, input, lessonAgent(agent.id, agent.prompt.version));
  const r = await runAgent(db, agent, subject, input, run);
  const outcome = r.error ? `ERROR ${r.error}` : `${r.result!.filed} filed${r.result!.dropped.length ? `, dropped: ${r.result!.dropped.join('; ')}` : ''}`;
  console.log(`pipeline result ${subject.kind} ${subject.id} ${input.episode.source_id} ${subject.kind === 'window' ? `window ${subject.id}` : input.episode.title.slice(0, 70)} -> ${outcome}`);
  return { error: r.error, filed: r.result?.filed ?? 0, dropped: r.result?.dropped ?? [], cost_usd: r.meta.cost_usd ?? 0 };
}

export type ReextractSummary = { subjects: number; calls: number; errors: number; retracted: number; filed: number; cost_usd: number };

// Claims marked `reextract` (a speaker or noise edit changed their source, or the clean agent or a person asked) send their
// subject back to the arguments agent at today's default version. Its store retracts every live claim of earlier calls on
// that subject. A subject stops after MAX_ATTEMPTS errored calls since its newest flagged claim's call.
export async function reextractOnce(
  db: Db, { limit = null, run, context = MEMORY_CONTEXT, subjectKind }: { limit?: number | null; run?: RunClaude; context?: boolean; subjectKind?: 'episode' | 'window' } = {},
): Promise<ReextractSummary> {
  const sum: ReextractSummary = { subjects: 0, calls: 0, errors: 0, retracted: 0, filed: 0, cost_usd: 0 };
  const kinds = subjectKind ? [subjectKind] : ['episode', 'window'];
  const { rows } = await db.query(
    `select l.subject_kind, l.subject_id, array_agg(c.id::text) as flagged
     from claims c join llm_calls l on l.id = c.call_id
     where c.status = 'live' and c.reextract is not null and l.step = 'arguments' and l.subject_kind = any($3::text[])
     group by 1, 2
     having (select count(*) from llm_calls e where e.step = 'arguments' and e.subject_kind = l.subject_kind and e.subject_id = l.subject_id
             and e.id > max(l.id) and e.error is not null and e.error !~ '${ACCOUNT_ERROR}') < $1
     order by max(l.id) limit $2`, [MAX_ATTEMPTS, limit, kinds]);
  sum.subjects = rows.length;
  if (!rows.length) return sum;
  const agents = { episode: await argumentsAgent(ARGUMENTS_PROMPT), x: await argumentsAgent(X_PROMPT), window: await argumentsAgent(STREAM_PROMPT), video: await argumentsAgent(VIDEO_PROMPT) };
  for (const r of rows) {
    const kind = r.subject_kind as 'episode' | 'window';
    const [ep, bucket] = String(r.subject_id).split(':');
    try {
      const turns = kind === 'window' ? (await db.query(
        `select count(*)::int n from spans where episode_id = $1 and floor(t0 / $2) = $3 and noise = 'conversation'`, [ep, WINDOW_S, Number(bucket)])).rows[0].n : 1;
      if (turns === 0) {
        // Every turn of the window was marked noise: nothing is left to argue, so its claims go.
        await db.query(
          `update claims set status = 'retracted' where status = 'live' and call_id in (
             select id from llm_calls where step = 'arguments' and subject_kind = 'window' and subject_id = $1)`, [r.subject_id]);
        console.log(`reextract window ${r.subject_id} -> no conversation left, claims retracted`);
      } else {
        const input = kind === 'episode' ? await loadEpisodeInput(db, ep) : await loadWindowInput(db, ep, Number(bucket));
        // A window of a fetched video uses VIDEO_PROMPT; an X post episode uses X_PROMPT, matching the pending queries.
        const video = kind === 'window' && (await db.query(
          `select 1 from videos v join episodes e on e.stream_session_id = v.session_id::text where e.id = $1`, [ep])).rowCount! > 0;
        const x = kind === 'episode' && input.episode.kind === 'x';
        const a = await argue(db, agents[video ? 'video' : x ? 'x' : kind], { kind, id: r.subject_id }, input, run, context);
        sum.calls++;
        sum.cost_usd += a.cost_usd;
        if (a.error) sum.errors++;
        sum.filed += a.filed;
        // The account cannot pay or log in: the subjects after this one would fail the same way.
        if (isAccountError(a.error)) break;
      }
    } catch (err) {
      // One subject that cannot be read does not stop the others, or the pipeline step after this one.
      sum.errors++;
      console.log(`reextract ${kind} ${r.subject_id} -> ERROR ${(err as Error).message}`);
    }
    sum.retracted += (await db.query(`select count(*)::int n from claims where id::text = any($1) and status <> 'live'`, [r.flagged])).rows[0].n;
  }
  return sum;
}

export type StreamSummary = {
  spans: number; noise: NoiseSummary; voices: { matched: number; stored: number }; assigned: number; windows: number;
  cards: { speakers: number; roles: number; photos: number; crops: number };
};
// calls, errors, filed and dropped count the arguments agent (articles and stream windows); cost_usd counts every stage.
// reextract is set only when a subject was re-read.
export type PipelineSummary = { episodes: number; calls: number; errors: number; filed: number; dropped: number; cost_usd: number; streams?: StreamSummary; reextract?: ReextractSummary };

export type GateStageSummary = { episodes: number; cost_usd: number };

/** Wide gate, article fetch, episode building, daily topic discovery and X promotion. Runs independently of arguing. */
export async function gateStageOnce(
  db: Db,
  { limit = null, run, maxAgeDays = null, concurrency = 4, lookUp }:
    { limit?: number | null; run?: RunClaude; maxAgeDays?: number | null; concurrency?: number; lookUp?: (url: string) => Promise<Page> } = {},
): Promise<GateStageSummary> {
  const sum: GateStageSummary = { episodes: 0, cost_usd: 0 };
  if (limit !== 0) {
    sum.cost_usd += (await gateUntriaged(db, { limit, maxAgeDays: maxAgeDays ?? undefined, run, concurrency })).cost_usd;
    await fetchArticleText(db, { limit, maxAgeDays, lookUp });
  }
  sum.episodes += (await buildArticleEpisodes(db, { limit, maxAgeDays })).episodes;
  if (limit !== 0) {
    try {
      const ranRecently = (await db.query<{ ran: boolean }>(
        `select exists (
           select 1 from llm_calls
           where step = 'topics'
             and ((error is null and created_at > now() - interval '24 hours')
               or created_at > now() - interval '1 hour')
         ) or (
           select count(*) from llm_calls
           where step = 'topics'
             and created_at > now() - interval '24 hours'
         ) >= $1 as ran`,
        [MAX_ATTEMPTS],
      )).rows[0].ran;
      if (!ranRecently) {
        const discovered = await discoverOnce(db, { run });
        sum.cost_usd += discovered.cost_usd;
      }
    } catch (err) {
      console.error(`pipeline topics: ${(err as Error).message}`);
    }
    try {
      await promoteAuthors(db);
    } catch (err) {
      console.error(`pipeline promote: ${(err as Error).message}`);
    }
    sum.episodes += (await buildXEpisodes(db)).episodes;
  }
  return sum;
}

/** Argues pending X and article episodes concurrently, then re-extracts any flagged episodes. */
export async function argueArticlesOnce(
  db: Db,
  { limit = null, run, version = ARGUMENTS_PROMPT, prompt, context = MEMORY_CONTEXT, maxAgeDays = null, concurrency = 1, reextract = true }:
    { limit?: number | null; run?: RunClaude; version?: string; prompt?: Prompt; context?: boolean; maxAgeDays?: number | null; concurrency?: number; reextract?: boolean } = {},
): Promise<PipelineSummary> {
  const sum: PipelineSummary = { episodes: 0, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 };
  let halted = false;
  const argueAndCount = async (agent: Agent<EpisodeInput, ArgumentsDraft, Filed>, subject: { kind: 'episode' | 'window'; id: string }, input: EpisodeInput) => {
    const a = await argue(db, agent, subject, input, run, context);
    sum.calls++;
    sum.cost_usd += a.cost_usd;
    if (a.error) sum.errors++;
    sum.filed += a.filed;
    sum.dropped += a.dropped.length;
    if (isAccountError(a.error) && !halted) {
      halted = true;
      console.error(`pipeline halted: account error, nothing more is argued in this pass: ${a.error!.slice(0, 200)}`);
    }
  };
  const xCap = xArguePerPass();
  const xLimit = xCap === null ? limit : limit === null ? xCap : Math.min(limit, xCap);
  for (const [scope, v, p, age, scopeLimit] of [
    ['x', X_PROMPT, undefined, null, xLimit],
    ['article', version, prompt, maxAgeDays, limit],
  ] as const) {
    const agent = await argumentsAgent(v, p);
    const queue = await pendingEpisodes(db, v, scopeLimit, age, scope);
    const worker = async () => {
      for (let input = queue.shift(); input && !halted; input = queue.shift()) await argueAndCount(agent, { kind: 'episode', id: input.episode.id }, input);
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  }
  if (reextract && !halted) {
    const re = await reextractOnce(db, { limit, run, context, subjectKind: 'episode' });
    if (re.subjects) {
      sum.reextract = re;
      sum.cost_usd += re.cost_usd;
    }
  }
  return sum;
}

/**
 * Builds stream/video episodes, labels live noise, links speakers/voiceprints/cards, then argues pending windows.
 * Different videos run in parallel up to `concurrency`; windows of the same video stay ordered via `eachConcurrent`
 * so window k+1 sees window k's claims and newly proposed entities.
 */
export async function argueVideosOnce(
  db: Db,
  { limit = null, run, context = MEMORY_CONTEXT, concurrency = 1, reextract = true }:
    { limit?: number | null; run?: RunClaude; context?: boolean; concurrency?: number; reextract?: boolean } = {},
): Promise<PipelineSummary> {
  const sum: PipelineSummary = { episodes: 0, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 };
  let halted = false;
  const argueAndCount = async (agent: Agent<EpisodeInput, ArgumentsDraft, Filed>, subject: { kind: 'episode' | 'window'; id: string }, input: EpisodeInput) => {
    const a = await argue(db, agent, subject, input, run, context);
    sum.calls++;
    sum.cost_usd += a.cost_usd;
    if (a.error) sum.errors++;
    sum.filed += a.filed;
    sum.dropped += a.dropped.length;
    if (isAccountError(a.error) && !halted) {
      halted = true;
      console.error(`pipeline halted: account error, nothing more is argued in this pass: ${a.error!.slice(0, 200)}`);
    }
  };
  const built = await buildStreamEpisodes(db);
  sum.episodes += built.episodes;
  await labelVideoTurns(db);
  const noise = await noiseOnce(db, { run, limit });
  const voices = await matchVoices(db);
  const { assigned } = await assignSpeakers(db);
  const cards = await adoptCards(db);
  const { stored } = await storeVoiceprints(db);
  sum.cost_usd += noise.cost_usd;
  let windows = 0;
  for (const [scope, version] of [['live', STREAM_PROMPT], ['video', VIDEO_PROMPT]] as const) {
    const pending = halted ? [] : await pendingWindows(db, limit, scope);
    const agent = await argumentsAgent(version);
    const match = scope === 'video' && pending.length ? buildMatcher(await loadAliases(db)) : undefined;
    await eachConcurrent(
      pending,
      concurrency,
      async (w) => {
        if (halted) return;
        const [ep, bucket] = w.windowId.split(':');
        await argueAndCount(agent, { kind: 'window', id: w.windowId }, scope === 'video' ? await loadWindowInput(db, ep, Number(bucket), match) : w);
      },
      (w) => [w.episode.id],
    );
    windows += pending.length;
  }
  sum.streams = { spans: built.spans, noise, voices: { ...voices, stored }, assigned, windows, cards };
  if (reextract && !halted) {
    const re = await reextractOnce(db, { limit, run, context, subjectKind: 'window' });
    if (re.subjects) {
      sum.reextract = re;
      sum.cost_usd += re.cost_usd;
    }
  }
  return sum;
}

export async function pipelineOnce(
  db: Db,
  { limit = null, run, version = ARGUMENTS_PROMPT, prompt, streams = true, context = MEMORY_CONTEXT, maxAgeDays = null, concurrency = 1, gateConcurrency = concurrency, lookUp }:
    // maxAgeDays: articles published longer ago are never argued; old news is not worth a model call. null = no cutoff.
    { limit?: number | null; run?: RunClaude; version?: string; prompt?: Prompt; streams?: boolean | 'only'; context?: boolean; maxAgeDays?: number | null; concurrency?: number; gateConcurrency?: number; lookUp?: (url: string) => Promise<Page> } = {},
): Promise<PipelineSummary> {
  const sum: PipelineSummary = { episodes: 0, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 };
  const add = (part: PipelineSummary) => {
    sum.episodes += part.episodes;
    sum.calls += part.calls;
    sum.errors += part.errors;
    sum.filed += part.filed;
    sum.dropped += part.dropped;
    sum.cost_usd += part.cost_usd;
  };
  if (streams !== 'only') {
    const gated = await gateStageOnce(db, { limit, run, maxAgeDays, concurrency: gateConcurrency, lookUp });
    sum.episodes += gated.episodes;
    sum.cost_usd += gated.cost_usd;
    add(await argueArticlesOnce(db, { limit, run, version, prompt, context, maxAgeDays, concurrency, reextract: false }));
  }
  if (streams) {
    const vids = await argueVideosOnce(db, { limit, run, context, concurrency, reextract: false });
    add(vids);
    sum.streams = vids.streams;
  }
  const reextract = await reextractOnce(db, { limit, run, context });
  if (reextract.subjects) {
    sum.reextract = reextract;
    sum.cost_usd += reextract.cost_usd;
  }
  return sum;
}
