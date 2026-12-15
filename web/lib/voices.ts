import type { DebateBody } from "../../src/debate-types.ts";
import { claimsByIds, type ClaimView } from "./claims.ts";
import { pool } from "./db.ts";
import { formatClock, sourceName, withStart } from "./format.ts";

export function sourcePlatform(id: string, url: string): "x" | "youtube" | null {
  if (id === "x") return "x";
  if (/^https?:\/\/(?:[\w-]+\.)*(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(url)) return "youtube";
  return null;
}

export function voicePost(claim: ClaimView, personId?: string) {
  const person = claim.speakers.find((s) => (personId ? s.entity_id === personId : s.entity_id?.startsWith("p:")));
  if (!person?.entity_id) return null;
  const evidence = claim.evidence.filter((e) =>
    e.speaker_id ? e.speaker_id === person.entity_id : e.speaker_name === person.name,
  );
  const direct = evidence
    .filter((e) => e.attribution === "primary" && e.quote.trim() && !e.re_report_of)
    .sort((a, b) => b.quote.length - a.quote.length)[0];
  const source = direct ?? evidence[0];
  const episode = source?.episode;
  const time = episode?.kind === "stream" ? source.t0 : null;
  const platform = episode ? sourcePlatform(episode.source_id, episode.url) : null;
  return {
    claim,
    person: { ...person, id: person.entity_id },
    quote: direct && (direct.quote.length >= 40 || /[.?!]$/.test(direct.quote.trim())) ? direct.quote.trim() : undefined,
    sourceSpan: source?.span_id,
    sourceId: episode?.source_id,
    at: source?.said_at ?? claim.first_said_at,
    source:
      episode?.url && /^https?:\/\//.test(episode.url)
        ? {
            platform,
            timestamp: time != null ? formatClock(time) : null,
            label: platform === "youtube"
              ? time != null ? `YouTube · ${formatClock(time)}` : "YouTube"
              : time != null ? `Watch at ${formatClock(time)}` : sourceName(episode.source_id, episode.url),
            href: time != null ? withStart(episode.url, time) : episode.url,
          }
        : null,
  };
}

export function voiceDetail(claim: ClaimView) {
  const post = claim.speakers.length === 1 ? voicePost(claim) : null;
  const lead = claim.evidence.find(e => e.span_id === post?.sourceSpan && !e.re_report_of)
    ?? claim.evidence.find(e => !e.re_report_of) ?? claim.evidence[0];
  return {
    quote: post?.quote,
    lead,
    additional: claim.evidence.filter(e => e !== lead),
  };
}

export type VoicePost = NonNullable<ReturnType<typeof voicePost>>;
export const timelineHref = (id: string) => `/people/${encodeURIComponent(id)}`;
export const compareHref = (id: string) => `/compare?topic=${encodeURIComponent(id)}`;

export function storySpeakers(claims: ClaimView[]) {
  const speakers = new Map<string, VoicePost[]>();
  for (const claim of claims) {
    for (const { entity_id: id } of claim.speakers) {
      if (!id?.startsWith("p:")) continue;
      const post = voicePost(claim, id);
      if (!post?.source) continue;
      const posts = speakers.get(id) ?? [];
      posts.push(post);
      speakers.set(id, posts);
    }
  }
  const priority = (post: VoicePost) =>
    (post.claim.kind === "opinion" || post.claim.kind === "prediction" ? 2 : 0) + Number(!!post.quote);
  const compare = (a: VoicePost, b: VoicePost) => priority(b) - priority(a) || Date.parse(b.at) - Date.parse(a.at);
  return [...speakers.values()].map(posts => posts.sort(compare)).sort((a, b) => compare(a[0], b[0]));
}

export type Side = "bullish" | "bearish";
export type Debate = {
  topic: { id: string; name: string };
  bullish: VoicePost[];
  bearish: VoicePost[];
  counts: Record<Side, number>;
};

export const contested = (d: Debate) => d.bullish.length > 0 && d.bearish.length > 0;

/** One entry per topic people took a side on: each side's voices, best quote first, most contested topic first. */
export function debates(posts: VoicePost[], totals = new Map<string, Record<Side, number>>()): Debate[] {
  const groups = new Map<string, Debate>();
  for (const post of posts) {
    const stance = post.claim.stance;
    const topic = stance && post.claim.entities.find((e) => e.id === stance.entity_id);
    if (!topic || stance.value === "neutral") continue;
    const debate = groups.get(topic.id) ?? { topic, bullish: [], bearish: [], counts: { bullish: 0, bearish: 0 } };
    groups.set(topic.id, debate);
    if ([...debate.bullish, ...debate.bearish].some((p) => p.person.id === post.person.id)) continue;
    debate[stance.value].push(post);
  }
  const list = [...groups.values()];
  for (const debate of list) {
    const quality = (p: VoicePost) =>
      !p.quote ? 0 : p.quote.toLowerCase().includes(debate.topic.name.toLowerCase()) ? 2 : 1;
    const order = (a: VoicePost, b: VoicePost) => quality(b) - quality(a) || Date.parse(b.at) - Date.parse(a.at);
    debate.bullish.sort(order);
    debate.bearish.sort(order);
    debate.counts = totals.get(debate.topic.id) ?? { bullish: debate.bullish.length, bearish: debate.bearish.length };
  }
  const minority = (d: Debate) => Math.min(d.counts.bullish, d.counts.bearish);
  const voices = (d: Debate) => d.counts.bullish + d.counts.bearish;
  return list.sort((a, b) => minority(b) - minority(a) || voices(b) - voices(a));
}

/** Topics with people on both sides: each person's latest stance from the 30 days before the newest one, up to `perSide` voices a side. */
export async function listDebates(perSide: number) {
  const { rows } = await pool.query<{ id: string; topic: string; stance: Side; total: number }>(`
    with sides as (
      select *, count(*) over (partition by topic, stance) as total,
        row_number() over (partition by topic, stance order by first_said_at desc, id desc) as rank
      from debate_voices
    )
    select id::text, topic, stance, total::int from sides where rank <= $1 and topic in (
      select topic from sides group by topic having count(distinct stance) = 2 order by count(*) desc limit 12
    )`, [perSide]);
  const totals = new Map<string, Record<Side, number>>();
  for (const row of rows) totals.set(row.topic, { bullish: 0, bearish: 0, ...totals.get(row.topic), [row.stance]: row.total });
  const claims = await claimsByIds(rows.map((row) => row.id));
  return debates(claims.flatMap((c) => voicePost(c) ?? []), totals).filter(contested);
}

export type ArgumentRow = { title: string; positions: Record<Side, string> } & Record<Side, VoicePost[]>;

/** A debate's voices split by the sub-question they argue over, busiest first; voices newer than the grouping land in a last "Other views" row. */
export function byArgument(debate: Debate, body: DebateBody): ArgumentRow[] {
  const left = new Set([...debate.bullish, ...debate.bearish].map((p) => p.claim.id));
  const rows: ArgumentRow[] = body.arguments.map((arg) => {
    const ids = new Set(arg.claims.filter((id) => left.delete(id)));
    const on = (side: Side) => debate[side].filter((p) => ids.has(p.claim.id));
    return { title: arg.title, positions: { bullish: arg.bullish, bearish: arg.bearish }, bullish: on("bullish"), bearish: on("bearish") };
  });
  const size = (r: ArgumentRow) => r.bullish.length + r.bearish.length;
  rows.sort((a, b) => size(b) - size(a));
  const on = (side: Side) => debate[side].filter((p) => left.has(p.claim.id));
  rows.push({ title: "Other views", positions: { bullish: "", bearish: "" }, bullish: on("bullish"), bearish: on("bearish") });
  return rows.filter(size);
}

export async function debateBody(topic: string): Promise<DebateBody | null> {
  const { rows } = await pool.query<{ body: DebateBody }>(
    `select body from topic_debates where topic = $1 order by version desc limit 1`, [topic]);
  return rows[0]?.body ?? null;
}
