import "server-only";
import { pool } from "./db.ts";
import { queuesSql, type QueueCounts } from "./queues.ts";

export type AgentRow = { step: string; version: string; calls: number; ok: number; errors: number; cost: number; avgMs: number; lastAt: string | null };

export type CallRow = {
  id: string;
  at: string;
  step: string;
  version: string;
  subject: string;
  title: string | null;
  error: string | null;
  dropped: string[] | null;
  drafted: number | null;
  filed: number;
  cost: number;
  ms: number | null;
};

export type DropReason = { step: string; reason: string; count: number; lastAt: string };

export type ReviewRow = {
  stage: string;
  version: string;
  judge: string;
  calls: number;
  reviewed: number;
  pass: number;
  grounded: number;
  faithful: number;
  entities: number;
  target: number;
  no_outlet: number;
  /** Null for review v1, which judged the prediction inside target. */
  prediction: number | null;
  lastAt: string | null;
};

export type EvalRunRow = { id: string; at: string; stage: string; version: string; judge: string | null; set: string; n: number; scores: Record<string, number>; cost: number };

/** An article episode waiting for the arguments agent, in the order the pipeline will take it (newest first). */
export type PendingRow = { id: string; source: string; title: string | null; url: string | null; at: string; spans: number; mentions: number; attempts: number; error: string | null };

/** Token counts from llm_calls.usage: fresh input, cache writes, cache reads and output. */
export type TokenSplit = { input: number; cacheWrite: number; cacheRead: number; output: number; cost: number; calls: number };
export type TokenUsage = {
  totals: TokenSplit;
  /** One point per hour over the last HOURS hours, oldest first, every hour present. */
  hourly: { at: string; tokens: number; cost: number }[];
  breakdown: (TokenSplit & { step: string; model: string })[];
};

export type Monitor = {
  totals: Record<string, number | null>;
  agents: AgentRow[];
  calls: CallRow[];
  drops: DropReason[];
  reviews: ReviewRow[];
  evals: EvalRunRow[];
  pending: number;
  pendingList: PendingRow[];
  tokens: TokenUsage;
};

const TOKEN_HOURS = 72;
const SPLIT = `coalesce(sum((usage->>'input_tokens')::bigint), 0)::float8 as input,
  coalesce(sum((usage->>'cache_creation_input_tokens')::bigint), 0)::float8 as "cacheWrite",
  coalesce(sum((usage->>'cache_read_input_tokens')::bigint), 0)::float8 as "cacheRead",
  coalesce(sum((usage->>'output_tokens')::bigint), 0)::float8 as output,
  coalesce(sum((usage->>'cost_usd')::float8), 0)::float8 as cost, count(*)::int as calls`;
const TOTAL = `coalesce((usage->>'input_tokens')::bigint, 0) + coalesce((usage->>'cache_creation_input_tokens')::bigint, 0)
  + coalesce((usage->>'cache_read_input_tokens')::bigint, 0) + coalesce((usage->>'output_tokens')::bigint, 0)`;

// Mirrors the CLI's --max-age-days default: older articles are skipped, not pending.
export const MAX_AGE_DAYS = 7;
const FRESH = `coalesce(e.published_at, e.created_at) > now() - interval '${MAX_AGE_DAYS} days'`;
const UNARGUED = `e.kind in ('article', 'x') and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.error is null)`;
const ATTEMPTS = `(select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text)`;

// A stream session a YouTube upload filled in is a video, not a live stream.
const LIVE = `not exists (select 1 from videos v where v.session_id = s.id)`;

// Edges of retracted or merged claims stay as history; the counts are of live claims only.
const LIVE_CLAIM = (col: string) => `exists (select 1 from claims k where k.id::text = ${col} and k.status = 'live')`;
const LINK = `rel in ('supports', 'attacks') and ${LIVE_CLAIM('src_id')} and ${LIVE_CLAIM('dst_id')}`;
const rate = (c: string) => `round(avg((v->>'${c}')::bool::int), 3)::float8 as ${c}`;

// ponytail: one round trip of scalar subqueries; fine at hackathon volume, move to rollup tables when it is slow.
export const COUNTS = `
with d as (select now() - interval '24 hours' as since),
utc_today as (select (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC') as since),
-- Reviews of production calls. Eval runs key all their calls as subject_kind 'eval' and are scored in eval_runs.
production_reviews as (select * from llm_calls where step = 'review' and subject_kind = 'call')
select
  (select count(*) from items i where i.triage = 'in' and i.story_of is null and i.source_id in (select id from sources where kind in ('rss', 'coingecko', 'telegram')))::int as items,
  (select count(*) from items i, d where i.triage = 'in' and i.story_of is null and i.ingested_at > since and i.source_id in (select id from sources where kind in ('rss', 'coingecko', 'telegram')))::int as items_day,
  (select count(*) from episodes)::int as episodes,
  (select count(*) from episodes, d where created_at > since)::int as episodes_day,
  (select count(*) from spans)::int as spans,
  (select count(*) from spans s join episodes e on e.id = s.episode_id, d where e.created_at > since)::int as spans_day,
  (select count(*) from span_mentions)::int as mentions,
  (select count(*) from span_mentions m join spans s on s.id = m.span_id join episodes e on e.id = s.episode_id, d where e.created_at > since)::int as mentions_day,
  (select count(*) from claims where status = 'live')::int as live,
  (select count(*) from claims, d where status = 'live' and created_at > since)::int as live_day,
  (select count(*) from claims where status = 'retracted')::int as retracted,
  (select count(*) from claims, d where status = 'retracted' and created_at > since)::int as retracted_day,
  (select count(*) from edges where retracted_at is null and ${LINK})::int as links,
  (select count(*) from edges, d where retracted_at is null and ${LINK} and created_at > since)::int as links_day,
  (select count(*) from edges where retracted_at is null and rel = 'voices' and ${LIVE_CLAIM('dst_id')})::int as voices,
  (select count(*) from edges, d where retracted_at is null and rel = 'voices' and ${LIVE_CLAIM('dst_id')} and created_at > since)::int as voices_day,
  (select count(distinct claim_id) from claim_moves)::int as moved,
  (select count(*) from claim_moves)::int as moves,
  (select count(*) from claims c where c.status = 'live' and not exists (select 1 from claim_moves m where m.claim_id = c.id))::int as unmoved,
  (select coalesce(sum(jsonb_array_length(output->'claims')), 0) from llm_calls where step = 'arguments' and subject_kind is distinct from 'eval' and error is null)::int as drafted,
  (select coalesce(sum(jsonb_array_length(output->'claims')), 0) from llm_calls, d where step = 'arguments' and subject_kind is distinct from 'eval' and error is null and created_at > since)::int as drafted_day,
  (select coalesce(sum(jsonb_array_length(output->'claims')), 0) from llm_calls where step = 'arguments' and subject_kind = 'window' and error is null)::int as drafted_windows,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step = 'arguments' and subject_kind = 'window')::float8 as last_window_call_at,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step = 'arguments' and subject_kind = 'episode')::float8 as last_episode_call_at,
  (select count(distinct entity_id) from entity_profiles)::int as people_enriched,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step in ('roles', 'activities'))::float8 as last_enrich_at,
  (select count(*) from llm_calls, unnest(dropped) where subject_kind is distinct from 'eval')::int as drops,
  (select count(*) from llm_calls, unnest(dropped), d where subject_kind is distinct from 'eval' and created_at > since)::int as drops_day,
  (select count(*) from claims)::int as filed,
  (select extract(epoch from max(ingested_at)) * 1000 from items where triage = 'in' and source_id in (select id from sources where kind in ('rss', 'coingecko', 'telegram')))::float8 as last_item_at,
  (select extract(epoch from max(created_at)) * 1000 from episodes)::float8 as last_episode_at,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where subject_kind is distinct from 'eval' and step <> 'review')::float8 as last_call_at,
  (select count(*) from production_reviews r, jsonb_array_elements(r.output->'reviews') v where r.error is null)::int as reviewed,
  (select count(*) from production_reviews r, jsonb_array_elements(r.output->'reviews') v where r.error is null
     and (v->>'grounded')::bool and (v->>'faithful')::bool and (v->>'entities')::bool and (v->>'target')::bool and (v->>'no_outlet')::bool and coalesce((v->>'prediction')::bool, true))::int as review_pass,
  (select count(*) from production_reviews where error is not null)::int as review_errors,
  (select extract(epoch from max(created_at)) * 1000 from production_reviews)::float8 as last_review_at,
  (select extract(epoch from max(created_at)) * 1000 from claims)::float8 as last_claim_at,
  (select count(*) from memories where status = 'active')::int as lessons_active,
  (select count(*) from memories where status = 'retired')::int as lessons_retired,
  (select count(*) from memories where status = 'promoted')::int as lessons_promoted,
  (select count(*) from llm_calls where context is not null and subject_kind is distinct from 'eval' and step not like '%:shadow')::int as context_calls,
  (select extract(epoch from greatest(max(created_at), max(updated_at))) * 1000 from memories)::float8 as last_lesson_at,
  (select count(*) from claims, d where created_at > since)::int as filed_day,
  (select count(*) from llm_calls where step = 'resolve' and error is null)::int as pairs,
  (select count(*) from claims where status = 'merged')::int as merged,
  (select count(*) from edges where rel = 're_report_of' and retracted_at is null)::int as re_reports,
  (select count(*) from edges where rel = 'refers_to' and retracted_at is null and ${LIVE_CLAIM('src_id')})::int as refers,
  (select count(*) from events)::int as events,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step in ('resolve', 'events'))::float8 as last_resolve_at,
  (select count(*) from stream_sessions s where ${LIVE})::int as sessions,
  (select count(*) from stream_sessions s where ${LIVE} and s.status in ('starting', 'live')
     and exists (select 1 from stream_segments g where g.session_id = s.id and g.created_at > now() - interval '10 minutes'))::int as live_sessions,
  (select count(*) from stream_segments g join stream_sessions s on s.id = g.session_id where ${LIVE})::int as segments,
  (select extract(epoch from max(g.created_at)) * 1000 from stream_segments g join stream_sessions s on s.id = g.session_id where ${LIVE})::float8 as last_segment_at,
  (select count(*) from videos)::int as videos,
  (select count(*) from videos where status = 'fetched')::int as videos_fetched,
  (select count(*) from videos where status = 'pending')::int as videos_pending,
  (select count(*) from videos where status in ('blocked', 'error'))::int as videos_failed,
  (select count(*) from stream_segments g join stream_sessions s on s.id = g.session_id where not ${LIVE})::int as video_segments,
  (select extract(epoch from greatest((select max(listed_at) from videos),
     (select max(g.created_at) from stream_segments g join stream_sessions s on s.id = g.session_id where not ${LIVE}))) * 1000)::float8 as last_video_at,
  (select count(*) from claim_verdicts)::int as verdicts,
  (select count(*) from claim_verdicts where verdict = 'true')::int as verdicts_true,
  (select count(*) from claim_verdicts where verdict = 'false')::int as verdicts_false,
  (select count(*) from llm_calls, d where step = 'verdict' and error is not null and created_at > since)::int as verdict_errors_day,
  (select extract(epoch from max(checked_at)) * 1000 from claim_verdicts)::float8 as last_verdict_at,
  (select count(*) from llm_calls where step = 'gate' and error is null)::int as gated,
  (select count(*) from llm_calls where step = 'gate' and error is null and output->>'extract' = 'true')::int as gate_yes,
  (select count(*) from llm_calls, d where step = 'gate' and error is not null and created_at > since)::int as gate_errors_day,
  (select count(*) from items where article_text is not null)::int as full_texts,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step = 'gate')::float8 as last_gate_at,
  (select count(*) from stories where status = 'open')::int as stories_open,
  (select count(*) from stories where status = 'merged')::int as stories_merged,
  (select count(*) from stories where status = 'closed')::int as stories_closed,
  (select count(*) from edges where rel = 'in_story' and retracted_at is null and ${LIVE_CLAIM('src_id')})::int as in_story,
  (select count(*) from story_briefs)::int as briefs,
  (select count(*) from llm_calls, d where step in ('story', 'story-merge', 'story-brief') and error is not null and created_at > since)::int as story_errors_day,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step in ('story', 'story-merge', 'story-brief'))::float8 as last_story_at,
  (select count(*) from story_moves)::int as story_moves,
  (select count(distinct story_id) from story_moves)::int as stories_moved,
  (select extract(epoch from max(computed_at)) * 1000 from story_moves)::float8 as last_story_move_at,
  (select count(*) from spans s join episodes e on e.id = s.episode_id where e.kind = 'stream')::int as stream_spans,
  (select count(*) from spans s join episodes e on e.id = s.episode_id where e.kind = 'stream' and s.noise is not null)::int as noise_labelled,
  (select count(*) from spans s join episodes e on e.id = s.episode_id where e.kind = 'stream' and s.noise is null
     and (select count(*) from llm_calls c where c.step = 'noise' and c.subject_kind = 'span' and c.subject_id = s.id::text) < 3)::int as noise_pending,
  (select count(*) from spans where noise = 'conversation')::int as conversation,
  (select count(*) from spans where noise = 'conversation' and voice_label is not null)::int as voiced,
  (select count(*) from spans where noise = 'conversation' and person_id is not null)::int as attributed,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step = 'noise')::float8 as last_noise_at,
  (select extract(epoch from max(updated_at)) * 1000 from stream_speakers)::float8 as last_speaker_at,
  (select count(*) from llm_calls, d where step = 'noise' and error is not null and created_at > since)::int as noise_errors_day,
  (select count(distinct person_id) from voiceprints)::int as voiceprints,
  (select count(*) from stream_speakers where method = 'voiceprint' and retracted_at is null)::int as voice_matched,
  (select count(*) from edges where rel = 'alias_of' and retracted_at is null)::int as aliases,
  (select count(*) from revisions where edit in ('add_alias', 'retract_alias', 'retract_speaker'))::int as identity_edits,
  (select extract(epoch from greatest((select max(created_at) from voiceprints), (select max(created_at) from revisions),
     (select max(updated_at) from session_voices))) * 1000)::float8 as last_identity_at,
  (select count(*) from revisions where edit <> 'undo')::int as clean_applied,
  (select count(*) from proposals where status = 'dropped')::int as clean_dropped,
  (select count(*) from proposals where status = 'pending')::int as clean_pending,
  (select count(*) from revisions where undone_at is not null)::int as clean_undone,
  (select count(*) from claims where reextract is not null and status = 'retracted')::int as reextracted,
  (select extract(epoch from greatest((select max(created_at) from proposals), (select max(created_at) from revisions))) * 1000)::float8 as last_clean_at,
  (select count(*) from episodes e where ${UNARGUED} and ${ATTEMPTS} < 3 and ${FRESH} and exists (select 1 from spans s where s.episode_id = e.id))::int as pending,
  (select count(*) from episodes e where ${UNARGUED} and ${ATTEMPTS} < 3 and not ${FRESH})::int as stale,
  (select count(*) from episodes e where e.kind in ('article', 'x') and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.error is null)
     and (select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text) >= 3)::int as gave_up,
  (select coalesce(sum(items), 0) from x_runs, utc_today where started_at >= utc_today.since)::int as x_items_day,
  (select coalesce(sum(coalesce(cost_usd, items * 0.16 / 1000.0)), 0) from x_runs, utc_today where started_at >= utc_today.since)::float8 as x_cost_day,
  (select case when error is not null then 1 else 0 end from x_runs, utc_today where started_at >= utc_today.since order by started_at desc, id desc limit 1)::int as x_last_error_day,
  (select extract(epoch from max(started_at)) * 1000 from x_runs)::float8 as last_x_at`;

export async function monitor(tab: string): Promise<Monitor> {
  const [counts, agents, calls, drops, reviews, evals, pendingList, tokTotals, tokHourly, tokBreakdown] = await Promise.all([
    pool.query(COUNTS),
    // Every production agent call keyed by a subject, so agents added in later phases show up here with no change. Eval
    // calls are left out: their scores and spend are in eval_runs.
    pool.query<AgentRow>(
      `select step, prompt_version as version, count(*)::int as calls, count(*) filter (where error is null)::int as ok, count(error)::int as errors,
              coalesce(sum((usage->>'cost_usd')::float8), 0) as cost, coalesce(avg(duration_ms), 0)::int as "avgMs",
              to_char(max(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "lastAt"
       from llm_calls where subject_kind is not null and subject_kind is distinct from 'eval' group by 1, 2 order by 1, 2`,
    ),
    tab !== "calls" ? { rows: [] } : pool.query<CallRow>(
      `select c.id::text, to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, c.step, c.prompt_version as version,
              c.subject_kind || ':' || c.subject_id as subject,
              (select e.title from episodes e where c.subject_kind = 'episode' and e.id::text = c.subject_id) as title,
              c.error, c.dropped, case when c.error is null then jsonb_array_length(c.output->'claims') end as drafted,
              (select count(*) from claims k where k.call_id = c.id)::int as filed,
              coalesce((c.usage->>'cost_usd')::float8, 0) as cost, c.duration_ms as ms
       from llm_calls c where c.subject_kind is not null and c.subject_kind is distinct from 'eval' order by c.created_at desc limit 30`,
    ),
    // Reasons carry ids (claim keys, span numbers, entity ids); masking them groups the same rule together.
    tab !== "quality" ? { rows: [] } : pool.query<DropReason>(
      `select step, reason, count(*)::int as count, to_char(max(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "lastAt"
       from (select step, created_at,
               regexp_replace(regexp_replace(regexp_replace(r, '^claim [^:]+: ', ''), '(speaker|target|non-asset|link) \\S+', '\\1 …', 'g'), '\\d+', 'N', 'g') as reason
             from llm_calls, unnest(dropped) r where subject_kind is distinct from 'eval') x
       group by 1, 2 order by 3 desc, 1, 2 limit 100`,
    ),
    // Production reviews only: each review call is keyed by the call it reviewed; eval runs are in eval_runs.
    tab !== "quality" ? { rows: [] } : pool.query<ReviewRow>(
      `select a.step as stage, a.prompt_version as version, r.prompt_version as judge, count(distinct r.id)::int as calls, count(*)::int as reviewed,
              round(avg(((v->>'grounded')::bool and (v->>'faithful')::bool and (v->>'entities')::bool and (v->>'target')::bool and (v->>'no_outlet')::bool and coalesce((v->>'prediction')::bool, true))::int), 3)::float8 as pass,
              ${["grounded", "faithful", "entities", "target", "no_outlet", "prediction"].map(rate).join(", ")},
              to_char(max(r.created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "lastAt"
       from llm_calls r join llm_calls a on a.id::text = r.subject_id, jsonb_array_elements(r.output->'reviews') v
       where r.step = 'review' and r.subject_kind = 'call' and r.error is null
       group by 1, 2, 3 order by 1, 2, 3`,
    ),
    tab !== "quality" ? { rows: [] } : pool.query<EvalRunRow>(
      `select id::text, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, stage, prompt_version as version, judge_version as judge,
              set_hash as set, n, scores, cost_usd as cost
       from eval_runs order by id desc limit 20`,
    ),
    tab !== "overview" ? { rows: [] } : pool.query<PendingRow>(
      `select e.id::text, e.source_id as source, e.title, e.url,
              to_char(coalesce(e.published_at, e.created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
              (select count(*) from spans s where s.episode_id = e.id)::int as spans,
              (select count(distinct m.entity_id) from span_mentions m join spans s on s.id = m.span_id where s.episode_id = e.id)::int as mentions,
              ${ATTEMPTS}::int as attempts,
              (select c.error from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text order by c.id desc limit 1) as error
       from episodes e
       where ${UNARGUED} and ${ATTEMPTS} < 3 and ${FRESH} and exists (select 1 from spans s where s.episode_id = e.id)
       order by e.id desc limit 50`,
    ),
    pool.query<TokenSplit>(`select ${SPLIT} from llm_calls`),
    tab !== "usage" ? { rows: [] } : pool.query<{ at: string; tokens: number; cost: number }>(
      `select to_char(h at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
              coalesce(sum(${TOTAL}), 0)::float8 as tokens, coalesce(sum((usage->>'cost_usd')::float8), 0)::float8 as cost
       from generate_series(date_trunc('hour', now()) - interval '${TOKEN_HOURS - 1} hours', date_trunc('hour', now()), interval '1 hour') h
       left join llm_calls c on date_trunc('hour', c.created_at) = h
       group by h order by h`,
    ),
    tab !== "usage" ? { rows: [] } : pool.query<TokenSplit & { step: string; model: string }>(
      `select step, coalesce(model, '-') as model, ${SPLIT} from llm_calls group by 1, 2 order by sum(${TOTAL}) desc nulls last`,
    ),
  ]);
  const x = counts.rows[0];
  return { totals: x, agents: agents.rows, calls: calls.rows, drops: drops.rows, reviews: reviews.rows, evals: evals.rows, pending: x.pending, pendingList: pendingList.rows,
    tokens: { totals: tokTotals.rows[0], hourly: tokHourly.rows, breakdown: tokBreakdown.rows } };
}

const QUEUE_TTL_MS = 30_000;
let queueCounts: { at: number; counts: Promise<QueueCounts> } | undefined;
let latest: { at: number; counts: QueueCounts } | null = null;

function loadQueues() {
  if (!queueCounts || Date.now() - queueCounts.at > QUEUE_TTL_MS) {
    const counts = pool.query<QueueCounts>(queuesSql(MAX_AGE_DAYS)).then((r) => r.rows[0]);
    const entry = { at: Infinity, counts };
    queueCounts = entry;
    counts.then(
      (counts) => {
        entry.at = Date.now();
        latest = { at: entry.at, counts };
      },
      () => {
        if (queueCounts === entry) queueCounts = undefined;
      },
    );
  }
  return queueCounts.counts;
}

export function overviewQueues() {
  void loadQueues();
  return latest && Date.now() - latest.at < 2 * QUEUE_TTL_MS ? latest.counts : null;
}

