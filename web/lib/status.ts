import "server-only";
import { pool } from "./db.ts";
import { sourceName } from "./format.ts";
import { liveState, type LiveState, type SessionStatus } from "./live.ts";
import { sourceGroup, type SourceGroup } from "./sources.ts";
import type { SourceKind } from "./types.ts";

export type SourceStatus = {
  id: string;
  name: string;
  kind: SourceKind;
  group: SourceGroup;
  policy: "always" | "gate";
  polledAt: string | null;
  pollError: string | null;
  lastItemAt: string | null;
  items24h: number;
  in24h: number;
  pending: number;
  /** A YouTube channel's RSS feed: grouped apart from news on /status. */
  youtube: boolean;
};

/** Per source: last fetch, the last day's items and how many were triaged in, and items still waiting for extraction
 *  (triaged in, not a repeat story, not screened out by the gate, no successful extraction yet, fewer than 3 tries). */
export async function sourceStatus(): Promise<SourceStatus[]> {
  const { rows } = await pool.query<{
    id: string;
    kind: SourceKind;
    url: string;
    about: string | null;
    extract: "always" | "gate";
    polled_at: Date | null;
    poll_error: string | null;
    last_item_at: Date | null;
    items_24h: number;
    in_24h: number;
    pending: number;
  }>(
    `select s.id, s.kind, s.url, s.about, s.extract, s.polled_at, s.poll_error,
       (select max(i.ingested_at) from items i where i.source_id = s.id) as last_item_at,
       (select count(*) from items i where i.source_id = s.id and i.ingested_at > now() - interval '24 hours')::int as items_24h,
       (select count(*) from items i where i.source_id = s.id and i.ingested_at > now() - interval '24 hours' and i.triage = 'in')::int as in_24h,
       (select count(*) from items i
        where i.source_id = s.id and i.triage = 'in' and i.story_of is null and s.kind <> 'treasury'
          and not exists (select 1 from llm_calls c where c.item_id = i.id and c.step = 'extract' and c.error is null)
          and (select count(*) from llm_calls c where c.item_id = i.id and c.step = 'extract') < 3
          and not exists (select 1 from llm_calls g where g.item_id = i.id and g.step = 'gate' and g.error is null and g.output->>'extract' = 'false')
       )::int as pending
     from sources s order by s.id`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: sourceName(r.id),
    kind: r.kind,
    group: sourceGroup(r),
    policy: r.extract,
    polledAt: r.polled_at?.toISOString() ?? null,
    pollError: r.poll_error,
    lastItemAt: r.last_item_at?.toISOString() ?? null,
    items24h: r.items_24h,
    in24h: r.in_24h,
    pending: r.pending,
    youtube: r.kind === "rss" && r.url.startsWith("https://www.youtube.com/feeds/videos.xml?channel_id="),
  }));
}

export type SessionRow = { id: string; kind: "live" | "video"; source: string; videoId: string; title: string | null; status: SessionStatus; state: LiveState; startedAt: string | null; lastSegmentAt: string | null };

/** Sessions on air or starting, and any that ran in the last day. */
export async function streamSessions(): Promise<SessionRow[]> {
  const { rows } = await pool.query<{ id: string; kind: "live" | "video"; source_id: string; video_id: string; title: string | null; status: SessionStatus; started_at: Date | null; last_segment_at: Date | null }>(
    `select s.id, s.kind, s.source_id, s.video_id, (select v.title from videos v where v.video_id = s.video_id) as title, s.status, s.started_at,
       (select max(g.created_at) from stream_segments g where g.session_id = s.id) as last_segment_at
     from stream_sessions s
     where s.status in ('live', 'starting') or s.created_at > now() - interval '24 hours'
        or exists (select 1 from stream_segments g where g.session_id = s.id and g.created_at > now() - interval '24 hours')
     order by s.created_at desc`,
  );
  const now = Date.now();
  return rows.map((r) => {
    const lastSegmentAt = r.last_segment_at?.toISOString() ?? null;
    return {
      id: r.id,
      kind: r.kind,
      source: sourceName(r.source_id),
      videoId: r.video_id,
      title: r.title,
      status: r.status,
      state: liveState(r.status, lastSegmentAt, now),
      startedAt: r.started_at?.toISOString() ?? null,
      lastSegmentAt,
    };
  });
}

export type SpeechHealth =
  | { ok: true; host: string; profile: string; device: string; asr: string; activeSessions: number; capacity: number | null }
  | { ok: false; host: string; error: string };

/** The GPU box pushes to `fiber speech serve` every few seconds; each sync rewrites the one speech_host row. */
export async function speechHealth(): Promise<SpeechHealth> {
  const host = "the GPU box";
  if (!process.env.SPEECH_TOKEN) return { ok: false, host, error: "not live yet: SPEECH_TOKEN is not set on this server" };
  const { rows } = await pool.query<{ health: { profile: string; device: string; asr: string; active_sessions: number; capacity: number | null }; age: number }>(
    "select health, extract(epoch from now() - seen_at)::int as age from speech_host where id = 1",
  );
  const r = rows[0];
  if (!r) return { ok: false, host, error: "never heard from it" };
  if (r.age > 30) return { ok: false, host, error: `last heard ${r.age} s ago` };
  const h = r.health;
  return { ok: true, host, profile: h.profile, device: h.device, asr: h.asr, activeSessions: h.active_sessions, capacity: h.capacity };
}

export type CostRow = { step: string; model: string; calls: number; errors: number; cost: number; fresh: number; cacheWrite: number; cacheRead: number; output: number };
export type LlmCost = {
  hours: number;
  rows: CostRow[];
  total: number;
  calls: number;
  ok: number;
  major: number;
  gateYes: number;
  gateNo: number;
  repeats: number;
  triagedIn: number;
};

/** The numbers `fiber cost --hours N` prints (src/cli.ts `cost`), from the same queries. */
export async function llmCost(hours = 24): Promise<LlmCost> {
  const [rows, totals] = await Promise.all([
    pool.query<CostRow>(
      `select step, model, count(*)::int as calls, count(error)::int as errors,
              coalesce(sum((usage->>'cost_usd')::float8), 0) as cost,
              coalesce(sum((usage->>'input_tokens')::int), 0)::int as fresh,
              coalesce(sum((usage->>'cache_creation_input_tokens')::int), 0)::int as "cacheWrite",
              coalesce(sum((usage->>'cache_read_input_tokens')::int), 0)::int as "cacheRead",
              coalesce(sum((usage->>'output_tokens')::int), 0)::int as output
       from llm_calls where created_at > now() - make_interval(hours => $1) group by 1, 2 order by 1, 2`,
      [hours],
    ),
    pool.query<{ ok: number; major: number; gate_yes: number; gate_no: number; repeats: number; triaged_in: number }>(
      `with t as (select now() - make_interval(hours => $1) as since)
       select (select count(*) from signals, t where status = 'ok' and created_at > since)::int as ok,
              (select count(*) from signals, t where status = 'ok' and major and created_at > since)::int as major,
              (select count(*) from llm_calls, t where step = 'gate' and created_at > since and output->>'extract' = 'true')::int as gate_yes,
              (select count(*) from llm_calls, t where step = 'gate' and created_at > since and output->>'extract' = 'false')::int as gate_no,
              (select count(*) from items, t where story_of is not null and ingested_at > since)::int as repeats,
              (select count(*) from items, t where triage = 'in' and ingested_at > since)::int as triaged_in`,
      [hours],
    ),
  ]);
  const x = totals.rows[0];
  return {
    hours,
    rows: rows.rows,
    total: rows.rows.reduce((a, r) => a + r.cost, 0),
    calls: rows.rows.reduce((a, r) => a + r.calls, 0),
    ok: x.ok,
    major: x.major,
    gateYes: x.gate_yes,
    gateNo: x.gate_no,
    repeats: x.repeats,
    triagedIn: x.triaged_in,
  };
}
