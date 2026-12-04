import "server-only";
import { pool } from "./db.ts";
import type { Filter } from "./filters.ts";
import { formatClock, initials, mergeTurns, sourceName, speakerFromQuote, streamSpeaker, streamStart, withStart, ENTITY_TYPE_LABEL } from "./format.ts";
import type { Label } from "./labels.ts";
import { liveState } from "./live.ts";
import { buildPanels, type PanelSignal, type Panels } from "./panels.ts";
import { sourceGroup, type SourceGroup } from "./sources.ts";
import { getSignalMarkets } from "./markets.ts";
import { getSignalMoves } from "./signal-moves.ts";
import type { MarketTally } from "@/components/MarketTags";
import type { Attribution, EntityDetail, EntityRef, EntitySummary, EntityType, Profile, Role, SignalDetail, SignalView, SourceKind, Status, StreamSnapshot, Voice } from "./types.ts";

export const PAGE_SIZE = 50;

/** Fills each card's market tags and the moves after it, two queries per page. */
async function withMarkets(views: SignalView[]): Promise<SignalView[]> {
  const ids = views.map((v) => v.id);
  const [markets, moves] = await Promise.all([getSignalMarkets(ids), getSignalMoves(ids)]);
  return views.map((v) => ({ ...v, markets: markets[v.id] ?? [], moves: moves.get(String(v.id)) ?? [] }));
}

/** Signals of each item's latest successful extraction, so a new prompt version takes over item by item without
 *  hiding items it has not reached; older calls are kept for evals, not display. `visible` is the ok ones. */
const VISIBLE = `
extracted as (
  select s.*, coalesce(i.published_at, s.created_at) as at
  from signals s
  join items i on i.id = s.item_id
  where s.call_id is null or s.call_id = (
    select l.id from llm_calls l
    where l.item_id = s.item_id and l.step = 'extract' and l.error is null
    order by l.created_at desc, l.id desc
    limit 1
  )
),
visible as (select * from extracted where status = 'ok')`;

/** ▲/▼/● counts per market over visible claims from the last day. */
export async function getMarketTallies(hours = 24, limit = 16): Promise<MarketTally[]> {
  const { rows } = await pool.query<MarketTally>(
    `with ${VISIBLE}
     select sm.target,
            count(*) filter (where sm.direction = 'up')::int as up,
            count(*) filter (where sm.direction = 'down')::int as down,
            count(*) filter (where sm.direction = 'neutral')::int as neutral,
            count(*)::int as total
     from signal_markets sm join visible v on v.id = sm.signal_id
     where v.at > now() - make_interval(hours => $1)
     group by sm.target
     order by total desc, sm.target
     limit $2`,
    [hours, limit],
  );
  return rows;
}

const SIGNAL_COLUMNS = `
  v.id, v.statement, v.kind, v.polarity, v.major, v.quote, v.at, v.at::text as at_key, v.status, v.attribution,
  case when l.signal_id is not null then json_build_object('show', l.show, 'major', l.major, 'duplicate', l.duplicate) end as label,
  coalesce((
    select json_agg(json_build_object('source_id', r.source_id, 'url', r.url) order by r.ingested_at)
    from items r where r.story_of = v.item_id
  ), '[]') as repeats,
  i.url, i.title, i.source_id, src.kind as source_kind,
  case when src.kind = 'stream' then i.body end as body,
  sp.id as speaker_id, sp.name as speaker_name, sp.type as speaker_type,
  v.speaker_label, ss.name as voice_name, ss.role as voice_role, ss.entity_id as voice_entity_id, ss.evidence as voice_evidence,
  coalesce((
    select json_agg(json_build_object('id', e.id, 'name', e.name, 'type', e.type, 'role', se.role, 'image', p.image_url, 'headline', p.headline, 'roles', coalesce(p.roles, '[]')) order by se.role desc, e.name)
    from signal_entities se join entities e on e.id = se.entity_id left join entity_profiles p on p.entity_id = e.id
    where se.signal_id = v.id
  ), '[]') as entities,
  coalesce((
    select json_object_agg(p.entity_id, p.image_url) from entity_profiles p
    where p.image_url is not null and p.entity_id in (sp.id, ss.entity_id)
  ), '{}') as speaker_images
from extracted v
join items i on i.id = v.item_id
join sources src on src.id = i.source_id
left join entities sp on sp.id = v.speaker_entity_id
left join stream_speakers ss on ss.session_id = i.stream_session_id and ss.label = v.speaker_label
left join labels l on l.signal_id = v.id`;

/** `voice` is a named stream voice with no registry person, matched by name. */
export type Scope = { entity?: string | null; speaker?: string | null; voice?: string | null };

/** Source ids per feed group, grouped by `sourceGroup` over the sources table so the mapping lives in one place. */
async function groupSources(): Promise<Record<SourceGroup, string[]>> {
  const { rows } = await pool.query<{ id: string; kind: SourceKind; about: string | null }>(`select id, kind, about from sources`);
  const out: Record<SourceGroup, string[]> = { crypto: [], macro: [], live: [], treasury: [] };
  for (const r of rows) out[sourceGroup(r)].push(r.id);
  return out;
}

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The WHERE clause for a filter and scope; values are appended to `params` and referenced by position. */
async function signalWhere(f: Filter, scope: Scope, params: unknown[]): Promise<string> {
  const p = (v: unknown) => `$${params.push(v)}`;
  const and: string[] = [f.all ? "true" : "v.status = 'ok'"];
  if (f.kind) and.push(`v.kind = ${p(f.kind)}`);
  if (f.major) and.push("v.major");
  if (f.source) and.push(`i.source_id = any(${p((await groupSources())[f.source])}::text[])`);
  if (f.unlabelled) and.push("l.signal_id is null");
  if (f.q) {
    const q = p(likePattern(f.q));
    and.push(`(v.statement ilike ${q} or v.quote ilike ${q} or sp.name ilike ${q} or ss.name ilike ${q}
      or exists (select 1 from signal_entities se join entities e on e.id = se.entity_id where se.signal_id = v.id and e.name ilike ${q}))`);
  }
  if (scope.entity) and.push(`exists (select 1 from signal_entities se where se.signal_id = v.id and se.entity_id = ${p(scope.entity)})`);
  if (scope.speaker) {
    const id = p(scope.speaker);
    and.push(`(v.speaker_entity_id = ${id} or ss.entity_id = ${id})`);
  }
  if (scope.voice) and.push(`ss.name = ${p(scope.voice)}`);
  return `where ${and.join("\n  and ")}`;
}

type SignalRow = {
  id: string;
  statement: string;
  kind: SignalView["kind"];
  polarity: SignalView["polarity"];
  major: boolean;
  quote: string;
  at: Date;
  at_key: string;
  url: string;
  title: string;
  source_id: string;
  source_kind: SignalView["source"]["kind"];
  body: string | null;
  speaker_id: string | null;
  speaker_name: string | null;
  speaker_type: EntityType | null;
  speaker_label: string | null;
  voice_name: string | null;
  voice_role: string | null;
  voice_entity_id: string | null;
  voice_evidence: string | null;
  status: Status;
  attribution: Attribution | null;
  label: Label | null;
  repeats: { source_id: string; url: string }[];
  entities: EntityRef[];
  speaker_images: Record<string, string>;
};

function toView(r: SignalRow): SignalView {
  const id = Number(r.id);
  const source = { id: r.source_id, kind: r.source_kind, name: sourceName(r.source_id) };
  let speaker: Omit<SignalView["speaker"], "image" | "evidence">;
  let watch: SignalView["watch"] = null;

  if (r.source_kind === "stream") {
    const found = r.body ? speakerFromQuote(r.body, r.quote) : null;
    speaker = streamSpeaker(
      source.name,
      r.speaker_label ?? found?.speaker ?? null,
      r.voice_name ? { name: r.voice_name, role: r.voice_role, entityId: r.voice_entity_id } : null,
      r.speaker_id && r.speaker_name ? { id: r.speaker_id, name: r.speaker_name } : null,
    );
    const at = streamStart(r.url) + (found?.offset ?? 0);
    watch = { href: withStart(r.url, at), clock: formatClock(at) };
  } else if (r.speaker_name && r.speaker_type) {
    speaker = {
      name: r.speaker_name,
      detail: `${ENTITY_TYPE_LABEL[r.speaker_type]} · ${source.name}`,
      avatar: initials(r.speaker_name),
      entityId: r.speaker_id,
      said: true,
      role: null,
    };
  } else {
    const subject = r.entities.find((e) => e.role === "subject");
    speaker = subject
      ? { name: subject.name, detail: `${ENTITY_TYPE_LABEL[subject.type]} · ${source.name}`, avatar: initials(subject.name), entityId: subject.id, said: false, role: null }
      : { name: source.name, detail: "News", avatar: initials(source.name), entityId: null, said: false, role: null };
  }

  const image = speaker.entityId
    ? (r.speaker_images[speaker.entityId] ?? r.entities.find((e) => e.id === speaker.entityId)?.image ?? null)
    : null;

  return {
    id,
    cursor: `${r.at_key}|${id}`,
    statement: r.statement,
    kind: r.kind,
    polarity: r.polarity,
    major: r.major,
    quote: r.quote,
    at: r.at.toISOString(),
    url: r.url,
    title: r.title,
    source,
    speaker: { ...speaker, image, evidence: r.source_kind === "stream" && r.voice_name ? r.voice_evidence : null },
    entities: r.entities,
    watch,
    status: r.status,
    attribution: r.attribution,
    label: r.label,
    alsoReportedBy: r.repeats.map((x) => ({ name: sourceName(x.source_id), url: x.url })),
    markets: [],
    moves: [],
  };
}

export function parseCursor(raw: string | null): { at: string; id: number } | null {
  if (!raw) return null;
  const cut = raw.lastIndexOf("|");
  const id = Number(raw.slice(cut + 1));
  if (cut <= 0 || !Number.isSafeInteger(id)) return null;
  return { at: raw.slice(0, cut), id };
}

/** Newest first by display time; `cursor` continues after the last card of the previous page. */
export async function listSignals(f: Filter, scope: Scope = {}, cursor: string | null = null): Promise<SignalView[]> {
  const c = parseCursor(cursor);
  const params: unknown[] = [];
  const where = await signalWhere(f, scope, params);
  const after = c ? `and (v.at, v.id) < ($${params.push(c.at)}::timestamptz, $${params.push(c.id)}::bigint)` : "";
  const { rows } = await pool.query<SignalRow>(
    `with ${VISIBLE} select ${SIGNAL_COLUMNS} ${where} ${after}
     order by v.at desc, v.id desc
     limit ${PAGE_SIZE}`,
    params,
  );
  return withMarkets(rows.map(toView));
}

export async function signalsAfter(afterId: number, f: Filter, scope: Scope = {}): Promise<SignalView[]> {
  const params: unknown[] = [];
  const where = await signalWhere(f, scope, params);
  const { rows } = await pool.query<SignalRow>(
    `with ${VISIBLE} select ${SIGNAL_COLUMNS} ${where} and v.id > $${params.push(afterId)}
     order by v.id asc
     limit ${PAGE_SIZE}`,
    params,
  );
  return withMarkets(rows.map(toView));
}

export async function maxSignalId(): Promise<number> {
  const { rows } = await pool.query<{ max: string | null }>(`select max(id) from signals`);
  return Number(rows[0]?.max ?? 0);
}

type SessionRow = {
  id: string;
  source_id: string;
  video_id: string;
  status: StreamSnapshot["session"]["status"];
  started_at: Date | null;
  last_segment_at: Date | null;
};

/** Every broadcast on air, live ones before ones still starting, newest first. With none on air, the last session, so the hero keeps its place. */
export async function liveStreams(): Promise<StreamSnapshot[]> {
  // Two sources can resolve to one broadcast (a channel's /live page and its watch URL); show it once.
  const { rows } = await pool.query<SessionRow>(
    `select * from (
       select distinct on (video_id) id, source_id, video_id, status, started_at, created_at,
         (select max(g.created_at) from stream_segments g where g.session_id = s.id) as last_segment_at
       from stream_sessions s order by video_id, created_at desc
     ) latest order by status = 'live' desc, created_at desc`,
  );
  const live = rows.filter((r) => r.status === "live" || r.status === "starting");
  return Promise.all((live.length ? live : rows.slice(0, 1)).map(snapshot));
}

async function snapshot(session: SessionRow): Promise<StreamSnapshot> {
  const names = await pool.query<{ label: string } & Voice>(
    `select label, name, role, evidence from stream_speakers where session_id = $1`,
    [session.id],
  );
  const seg = await pool.query<{ speaker: string | null; t0: number; text: string }>(
    `select speaker, t0, text from (
       select speaker, t0, text, id from stream_segments where session_id = $1 order by id desc limit 120
     ) recent order by id asc`,
    [session.id],
  );
  const lastSegmentAt = session.last_segment_at?.toISOString() ?? null;
  return {
    session: {
      id: session.id,
      sourceId: session.source_id,
      sourceName: sourceName(session.source_id),
      videoId: session.video_id,
      status: session.status,
      startedAt: session.started_at?.toISOString() ?? null,
      lastSegmentAt,
      state: liveState(session.status, lastSegmentAt, Date.now()),
    },
    turns: mergeTurns(seg.rows, Object.fromEntries(names.rows.map((n) => [n.label, n.name]))).slice(-8),
    voices: Object.fromEntries(names.rows.map(({ label, ...v }) => [label, v])),
  };
}

/** Entities with at least one visible signal, as speaker ("said") or tagged in signal_entities ("about"). */
export async function listEntities(types: EntityType[]): Promise<EntitySummary[]> {
  const { rows } = await pool.query<{
    id: string;
    name: string;
    type: EntityType;
    total: number;
    said: number;
    about: number;
    last_at: Date;
    latest: string;
    latest_said: boolean;
    image_url: string | null;
    headline: string | null;
    roles: Role[] | null;
  }>(
    `with ${VISIBLE},
     hits as (
       select speaker_entity_id as entity_id, id, statement, at, true as said from visible where speaker_entity_id is not null
       union all
       select se.entity_id, v.id, v.statement, v.at, false from visible v join signal_entities se on se.signal_id = v.id
     )
     select e.id, e.name, e.type,
       count(distinct h.id)::int as total,
       count(distinct h.id) filter (where h.said)::int as said,
       count(distinct h.id) filter (where not h.said)::int as about,
       max(h.at) as last_at,
       (array_agg(h.statement order by h.said desc, h.at desc, h.id desc))[1] as latest,
       bool_or(h.said) as latest_said,
       p.image_url, p.headline, p.roles
     from hits h join entities e on e.id = h.entity_id
     left join entity_profiles p on p.entity_id = e.id and p.source <> 'none'
     where e.type = any($1::text[])
     group by e.id, p.entity_id
     order by last_at desc, e.name`,
    [types],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    total: r.total,
    said: r.said,
    about: r.about,
    lastAt: r.last_at.toISOString(),
    latest: r.latest,
    latestSaid: r.latest_said,
    image: r.image_url,
    headline: r.headline,
    roles: r.roles ?? [],
  }));
}

type ProfileRow = { source: Profile["source"]; headline: string | null; summary: string | null; image_url: string | null; url: string | null; website: string | null; roles: Role[] };

export async function getEntity(id: string): Promise<EntityDetail | null> {
  const { rows } = await pool.query<{ id: string; name: string; type: EntityType; meta: { x_handle?: string }; aliases: number; profile: ProfileRow | null }>(
    `select e.id, e.name, e.type, e.meta,
       (select count(*) from entity_aliases a where a.entity_id = e.id)::int as aliases,
       (select row_to_json(p) from entity_profiles p where p.entity_id = e.id and p.source <> 'none') as profile
     from entities e where id = $1`,
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  const p = r.profile;
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    aliases: r.aliases,
    xHandle: r.meta?.x_handle ?? null,
    profile: p && { source: p.source, headline: p.headline, summary: p.summary, image: p.image_url, url: p.url, website: p.website, roles: p.roles },
  };
}

/** A claim, its article, and the other visible claims from the same article. */
export async function getSignal(id: number): Promise<SignalDetail | null> {
  const { rows } = await pool.query<SignalRow & { item_id: string }>(
    `with ${VISIBLE} select v.item_id, ${SIGNAL_COLUMNS} where v.id = $1`,
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  const [item, siblings] = await Promise.all([
    pool.query<{ published_at: Date | null; ingested_at: Date; body: string }>(
      `select published_at, ingested_at, body from items where id = $1`,
      [r.item_id],
    ),
    pool.query<SignalRow>(
      `with ${VISIBLE} select ${SIGNAL_COLUMNS} where v.item_id = $1 and v.id <> $2 and v.status = 'ok' order by v.major desc, v.id`,
      [r.item_id, id],
    ),
  ]);
  const [signal, ...others] = await withMarkets([toView(r), ...siblings.rows.map(toView)]);
  const it = item.rows[0];
  return {
    signal,
    article: {
      title: r.title,
      url: r.url,
      source: signal.source,
      publishedAt: it.published_at?.toISOString() ?? null,
      ingestedAt: it.ingested_at.toISOString(),
      // Stream bodies are whole transcripts and treasury bodies repeat the quote; only article text reads as an excerpt.
      excerpt: signal.source.kind === "rss" && it.body ? it.body : null,
    },
    siblings: others,
  };
}

export const PANEL_WINDOWS = [1, 7, 30] as const;
export type PanelWindow = (typeof PANEL_WINDOWS)[number];

/** TOPICS and SPEAKERS over the signals the feed would show in the last `days` days. */
export async function panels(f: Filter, scope: Scope, days: PanelWindow): Promise<Panels> {
  const params: unknown[] = [];
  const where = await signalWhere(f, scope, params);
  const { rows } = await pool.query<{
    polarity: PanelSignal["polarity"];
    speaker_id: string | null;
    speaker_name: string | null;
    voice_name: string | null;
    entities: PanelSignal["entities"];
  }>(
    `with ${VISIBLE}
     select v.polarity, sp.id as speaker_id, sp.name as speaker_name, ss.name as voice_name,
       coalesce((select json_agg(json_build_object('id', e.id, 'name', e.name, 'type', e.type))
                 from signal_entities se join entities e on e.id = se.entity_id where se.signal_id = v.id), '[]') as entities
     from extracted v
     join items i on i.id = v.item_id
     left join entities sp on sp.id = v.speaker_entity_id
     left join stream_speakers ss on ss.session_id = i.stream_session_id and ss.label = v.speaker_label
     left join labels l on l.signal_id = v.id
     ${where} and v.at > now() - make_interval(days => $${params.push(days)})`,
    params,
  );
  return buildPanels(rows.map((r): PanelSignal => ({
    polarity: r.polarity,
    speaker: r.speaker_id && r.speaker_name
      ? { param: "speaker", value: r.speaker_id, name: r.speaker_name }
      : r.voice_name ? { param: "voice", value: r.voice_name, name: r.voice_name } : null,
    entities: r.entities,
  })));
}

export async function labelCount(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from labels`);
  return rows[0].n;
}

/** Writes the label for one signal, replacing any earlier one, as `fiber label` would have stored it; null when
 *  there is no such signal. */
export async function saveLabel(signalId: number, label: Label): Promise<{ label: Label; total: number } | null> {
  const { rows } = await pool.query<Label>(
    `insert into labels (signal_id, show, major, duplicate)
     select id, $2, $3, $4 from signals where id = $1
     on conflict (signal_id) do update set show = excluded.show, major = excluded.major, duplicate = excluded.duplicate, labeled_at = now()
     returning show, major, duplicate`,
    [signalId, label.show, label.major, label.duplicate],
  );
  return rows[0] ? { label: rows[0], total: await labelCount() } : null;
}
