import "server-only";
import { pool } from "./db.ts";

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

export type Monitor = { totals: Record<string, number | null>; agents: AgentRow[]; calls: CallRow[]; drops: DropReason[]; pending: number };

// ponytail: one round trip of scalar subqueries; fine at hackathon volume, move to rollup tables when it is slow.
const COUNTS = `
with d as (select now() - interval '24 hours' as since)
select
  (select count(*) from items i where i.triage = 'in' and i.story_of is null and i.source_id in (select id from sources where kind in ('rss', 'coingecko')))::int as items,
  (select count(*) from items i, d where i.triage = 'in' and i.story_of is null and i.ingested_at > since and i.source_id in (select id from sources where kind in ('rss', 'coingecko')))::int as items_day,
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
  (select count(*) from edges where retracted_at is null and rel in ('supports', 'attacks'))::int as links,
  (select count(*) from edges, d where retracted_at is null and rel in ('supports', 'attacks') and created_at > since)::int as links_day,
  (select count(*) from edges where retracted_at is null and rel = 'voices')::int as voices,
  (select count(*) from edges, d where retracted_at is null and rel = 'voices' and created_at > since)::int as voices_day,
  (select count(distinct claim_id) from claim_moves)::int as moved,
  (select count(*) from claim_moves)::int as moves,
  (select count(*) from claims c where c.status = 'live' and not exists (select 1 from claim_moves m where m.claim_id = c.id))::int as unmoved,
  (select coalesce(sum(jsonb_array_length(output->'claims')), 0) from llm_calls where step = 'arguments' and error is null)::int as drafted,
  (select coalesce(sum(jsonb_array_length(output->'claims')), 0) from llm_calls, d where step = 'arguments' and error is null and created_at > since)::int as drafted_day,
  (select count(*) from llm_calls, unnest(dropped))::int as drops,
  (select count(*) from llm_calls, unnest(dropped), d where created_at > since)::int as drops_day,
  (select count(*) from claims)::int as filed,
  (select extract(epoch from max(ingested_at)) * 1000 from items where triage = 'in' and source_id in (select id from sources where kind in ('rss', 'coingecko')))::float8 as last_item_at,
  (select extract(epoch from max(created_at)) * 1000 from episodes)::float8 as last_episode_at,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where subject_kind is not null)::float8 as last_call_at,
  (select extract(epoch from max(created_at)) * 1000 from claims)::float8 as last_claim_at,
  (select count(*) from claims, d where created_at > since)::int as filed_day,
  (select count(*) from llm_calls where step = 'resolve' and error is null)::int as pairs,
  (select count(*) from claims where status = 'merged')::int as merged,
  (select count(*) from edges where rel = 're_report_of' and retracted_at is null)::int as re_reports,
  (select count(*) from edges where rel = 'refers_to' and retracted_at is null)::int as refers,
  (select count(*) from events)::int as events,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step in ('resolve', 'events'))::float8 as last_resolve_at,
  (select count(*) from stream_sessions)::int as sessions,
  (select count(*) from stream_sessions s where s.status in ('starting', 'live')
     and exists (select 1 from stream_segments g where g.session_id = s.id and g.created_at > now() - interval '10 minutes'))::int as live_sessions,
  (select count(*) from stream_segments)::int as segments,
  (select extract(epoch from max(created_at)) * 1000 from stream_segments)::float8 as last_segment_at,
  (select count(*) from spans s join episodes e on e.id = s.episode_id where e.kind = 'stream')::int as stream_spans,
  (select count(*) from spans s join episodes e on e.id = s.episode_id where e.kind = 'stream' and s.noise is not null)::int as noise_labelled,
  (select count(*) from spans s join episodes e on e.id = s.episode_id where e.kind = 'stream' and s.noise is null
     and (select count(*) from llm_calls c where c.step = 'noise' and c.subject_kind = 'span' and c.subject_id = s.id::text) < 3)::int as noise_pending,
  (select count(*) from spans where noise = 'conversation')::int as conversation,
  (select count(*) from spans where noise = 'conversation' and voice_label is not null)::int as voiced,
  (select count(*) from spans where noise = 'conversation' and person_id is not null)::int as attributed,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step = 'noise')::float8 as last_noise_at,
  (select extract(epoch from max(created_at)) * 1000 from llm_calls where step = 'speaker')::float8 as last_speaker_at,
  (select count(*) from llm_calls, d where step = 'noise' and error is not null and created_at > since)::int as noise_errors_day,
  (select count(*) from llm_calls, d where step = 'speaker' and error is not null and created_at > since)::int as speaker_errors_day,
  (select count(*) from episodes e where e.kind = 'article' and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.error is null)
     and (select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text) < 3)::int as pending,
  (select count(*) from episodes e where e.kind = 'article' and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text and c.error is null)
     and (select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'episode' and c.subject_id = e.id::text) >= 3)::int as gave_up`;

export async function monitor(): Promise<Monitor> {
  const [counts, agents, calls, drops] = await Promise.all([
    pool.query(COUNTS),
    // Every agent call keyed by a subject, so agents added in later phases show up here with no change.
    pool.query<AgentRow>(
      `select step, prompt_version as version, count(*)::int as calls, count(*) filter (where error is null)::int as ok, count(error)::int as errors,
              coalesce(sum((usage->>'cost_usd')::float8), 0) as cost, coalesce(avg(duration_ms), 0)::int as "avgMs",
              to_char(max(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "lastAt"
       from llm_calls where subject_kind is not null group by 1, 2 order by 1, 2`,
    ),
    pool.query<CallRow>(
      `select c.id::text, to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, c.step, c.prompt_version as version,
              c.subject_kind || ':' || c.subject_id as subject,
              (select e.title from episodes e where c.subject_kind = 'episode' and e.id::text = c.subject_id) as title,
              c.error, c.dropped, case when c.error is null then jsonb_array_length(c.output->'claims') end as drafted,
              (select count(*) from claims k where k.call_id = c.id)::int as filed,
              coalesce((c.usage->>'cost_usd')::float8, 0) as cost, c.duration_ms as ms
       from llm_calls c where c.subject_kind is not null order by c.created_at desc limit 30`,
    ),
    // Reasons carry ids (claim keys, span numbers, entity ids); masking them groups the same rule together.
    pool.query<DropReason>(
      `select step, reason, count(*)::int as count, to_char(max(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "lastAt"
       from (select step, created_at,
               regexp_replace(regexp_replace(regexp_replace(r, '^claim [^:]+: ', ''), '(speaker|target|non-asset|link) \\S+', '\\1 …', 'g'), '\\d+', 'N', 'g') as reason
             from llm_calls, unnest(dropped) r) x
       group by 1, 2 order by 3 desc, 1, 2 limit 20`,
    ),
  ]);
  const x = counts.rows[0];
  return { totals: x, agents: agents.rows, calls: calls.rows, drops: drops.rows, pending: x.pending };
}
