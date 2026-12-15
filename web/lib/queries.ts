import "server-only";
import { SPEAKER_HEADLINE } from "./speaker-headline.ts";
import { pool } from "./db.ts";
import type { Filter } from "./filters.ts";
import { formatClock, initials, mergeTurns, sourceName, speakerFromQuote, streamSpeaker, streamStart, withStart, ENTITY_TYPE_LABEL } from "./format.ts";
import type { Label } from "./labels.ts";
import { sourceGroup, type SourceGroup } from "./sources.ts";
import { getSignalMarkets } from "./markets.ts";
import { getSignalMoves } from "./signal-moves.ts";
import type { Attribution, EntityDetail, EntityRef, EntitySummary, EntityType, Profile, Role, SignalDetail, SignalView, SourceKind, Status, Turn } from "./types.ts";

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

const SIGNAL_COLUMNS = `
  v.id, v.statement, v.kind, v.polarity, v.major, v.quote, v.at, v.at::text as at_key, v.status, v.attribution,
  case when l.signal_id is not null then json_build_object('show', l.show, 'major', l.major, 'duplicate', l.duplicate) end as label,
  coalesce((
    select json_agg(json_build_object('source_id', r.source_id, 'url', r.url) order by r.ingested_at)
    from items r where r.story_of = v.item_id
  ), '[]') as repeats,
  i.url, i.title, i.image_url, i.source_id, src.kind as source_kind,
  case when src.kind = 'stream' then i.body end as body,
  sp.id as speaker_id, sp.name as speaker_name, sp.type as speaker_type,
  v.speaker_label, ss.name as voice_name, ss.role as voice_role, ss.entity_id as voice_entity_id, ss.evidence as voice_evidence,
  coalesce((
    select json_agg(json_build_object('id', e.id, 'name', e.name, 'type', e.type, 'symbol', e.meta->>'symbol', 'role', se.role, 'image', ei.image_url, 'headline', p.headline, 'roles', coalesce(p.roles, '[]')) order by se.role desc, e.name)
    from signal_entities se join entities e on e.id = se.entity_id left join entity_profiles p on p.entity_id = e.id left join entity_images ei on ei.entity_id = e.id
    where se.signal_id = v.id
  ), '[]') as entities,
  coalesce((
    select json_object_agg(ei.entity_id, ei.image_url) from entity_images ei
    where ei.image_url is not null and ei.entity_id in (sp.id, ss.entity_id)
  ), '{}') as speaker_images
from extracted v
join items i on i.id = v.item_id
join sources src on src.id = i.source_id
left join entities sp on sp.id = v.speaker_entity_id
left join stream_speakers ss on ss.session_id = i.stream_session_id and ss.label = v.speaker_label and ss.retracted_at is null
left join labels l on l.signal_id = v.id`;

/** `voice` is a named stream voice with no registry person, matched by name. */
export type Scope = { entity?: string | null; speaker?: string | null; voice?: string | null };

/** Source ids per feed group, grouped by `sourceGroup` over the sources table so the mapping lives in one place. */
async function groupSources(): Promise<Record<SourceGroup, string[]>> {
  const { rows } = await pool.query<{ id: string; kind: SourceKind; about: string | null }>(`select id, kind, about from sources`);
  const out: Record<SourceGroup, string[]> = { x: [], crypto: [], macro: [], live: [], treasury: [], videos: [] };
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
  image_url: string | null;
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
  const source = { id: r.source_id, kind: r.source_kind, name: sourceName(r.source_id, r.url) };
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
    image: r.image_url,
    source,
    speaker: { ...speaker, image, evidence: r.source_kind === "stream" && r.voice_name ? r.voice_evidence : null },
    entities: r.entities,
    watch,
    status: r.status,
    attribution: r.attribution,
    label: r.label,
    alsoReportedBy: r.repeats.map((x) => ({ name: sourceName(x.source_id, x.url), url: x.url })),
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

/**
 * The claims of the last `hours` of activity, newest first: the window ends at the newest claim, not the clock,
 * so trends still read when ingestion has paused. Capped, since it feeds counts rather than a reader.
 */
export async function signalsInWindow(hours = 24, cap = 1000): Promise<SignalView[]> {
  const { rows } = await pool.query<SignalRow>(
    `with ${VISIBLE} select ${SIGNAL_COLUMNS}
     where v.status = 'ok' and v.at > (select max(at) from visible) - make_interval(hours => $1)
     order by v.at desc, v.id desc
     limit $2`,
    [hours, cap],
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
       ei.image_url, p.headline, p.roles
     from hits h join entities e on e.id = h.entity_id
     left join entity_profiles p on p.entity_id = e.id and p.source <> 'none'
     left join entity_images ei on ei.entity_id = e.id
     where e.type = any($1::text[])
     group by e.id, p.entity_id, ei.image_url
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
  const { rows } = await pool.query<{ id: string; name: string; type: EntityType; meta: { x_handle?: string; symbol?: string; image?: string }; image: string | null; aliases: number; speaker_headline: string | null; profile: ProfileRow | null }>(
    `select en.id, en.name, en.type, en.meta, ei.image_url as image,
       (select count(*) from entity_aliases a where a.entity_id = en.id)::int as aliases,
       ${SPEAKER_HEADLINE} as speaker_headline, row_to_json(p) as profile
     from entities en left join entity_images ei on ei.entity_id = en.id
     left join entity_profiles p on p.entity_id = en.id and p.source <> 'none'
     where en.id = $1`,
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  const p = r.profile;
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    symbol: r.type === "asset" ? (r.meta?.symbol?.toUpperCase() ?? null) : null,
    image: r.image,
    aliases: r.aliases,
    xHandle: r.meta?.x_handle ?? null,
    speakerHeadline: r.speaker_headline,
    profile: p && { source: p.source, headline: p.headline, summary: p.summary, image: r.image, url: p.url, website: p.website, roles: p.roles },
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
    pool.query<{ published_at: Date | null; ingested_at: Date; body: string; article_text: string | null; image_url: string | null; session_id: string | null }>(
      `select published_at, ingested_at, body, article_text, image_url, stream_session_id as session_id from items where id = $1`,
      [r.item_id],
    ),
    pool.query<SignalRow>(
      `with ${VISIBLE} select ${SIGNAL_COLUMNS} where v.item_id = $1 and v.id <> $2 and v.status = 'ok' order by v.major desc, v.id`,
      [r.item_id, id],
    ),
  ]);
  const [signal, ...others] = await withMarkets([toView(r), ...siblings.rows.map(toView)]);
  const it = item.rows[0];
  const moment = it.session_id && signal.watch ? await streamMoment(it.session_id, streamStart(signal.watch.href)) : null;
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
      text: it.article_text,
      image: it.image_url,
    },
    moment,
    siblings: others,
  };
}

/** Seconds of transcript a claim page shows before and after the moment a claim was made. */
const MOMENT_BEFORE = 45;
const MOMENT_AFTER = 75;

/** A broadcast's video and the named transcript turns around `start` seconds. */
async function streamMoment(sessionId: string, start: number): Promise<SignalDetail["moment"]> {
  const [session, segments, names] = await Promise.all([
    pool.query<{ video_id: string }>(`select video_id from stream_sessions where id = $1`, [sessionId]),
    pool.query<{ speaker: string | null; t0: number; text: string }>(
      `select speaker, t0, text from stream_segments where session_id = $1 and t0 between $2 and $3 order by t0, id`,
      [sessionId, start - MOMENT_BEFORE, start + MOMENT_AFTER],
    ),
    pool.query<{ label: string; name: string }>(`select label, name from stream_speakers where session_id = $1 and retracted_at is null`, [sessionId]),
  ]);
  const videoId = session.rows[0]?.video_id;
  if (!videoId) return null;
  const turns: Turn[] = mergeTurns(segments.rows, Object.fromEntries(names.rows.map((n) => [n.label, n.name])));
  return { videoId, start, turns };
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
