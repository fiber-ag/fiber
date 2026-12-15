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

export type Comparison = {
  topic: { id: string; name: string };
  bullish: VoicePost;
  bearish: VoicePost;
};

export function pairViews(posts: VoicePost[]): Comparison[] {
  const groups = new Map<string, VoicePost[]>();
  for (const post of posts) {
    const id = post.claim.stance?.entity_id;
    if (!id) continue;
    const group = groups.get(id) ?? [];
    if (!group.some((p) => p.person.id === post.person.id)) group.push(post);
    groups.set(id, group);
  }
  const pairs: Comparison[] = [];
  for (const [id, group] of groups) {
    const quality = (p: VoicePost) => {
      const topic = p.claim.entities.find((e) => e.id === id);
      if (!p.quote || !topic) return 0;
      return p.quote.toLowerCase().includes(topic.name.toLowerCase()) ? 2 : 1;
    };
    group.sort((a, b) => quality(b) - quality(a));
    const bullish = group.find((p) => p.claim.stance?.value === "bullish");
    const bearish = group.find((p) => p.claim.stance?.value === "bearish");
    const topic = bullish?.claim.entities.find((e) => e.id === id);
    if (topic && bullish && bearish && Math.abs(Date.parse(bullish.at) - Date.parse(bearish.at)) <= 30 * 86400000)
      pairs.push({ topic, bullish, bearish });
  }
  const score = (pair: Comparison) => Number(!!pair.bullish.quote) + Number(!!pair.bearish.quote);
  const earlier = (pair: Comparison) => Math.min(Date.parse(pair.bullish.at), Date.parse(pair.bearish.at));
  return pairs.sort((a, b) => score(b) - score(a) || earlier(b) - earlier(a));
}

export async function comparisons() {
  const { rows } = await pool.query<{ id: string }>(`
    with latest as (
      select distinct on (c.stance_entity_id, v.src_id) c.id, c.first_said_at, c.stance_entity_id, c.stance
      from claims c join edges v on v.dst_id = c.id::text and v.rel = 'voices' and v.retracted_at is null
      join entities p on p.id = v.src_id and p.type = 'person'
      where c.status = 'live' and c.kind in ('opinion', 'prediction') and c.stance_entity_id is not null
        and not exists (select 1 from edges s where s.rel='voices' and s.dst_id=v.dst_id and s.retracted_at is null and s.src_id<>v.src_id)
      order by c.stance_entity_id, v.src_id, c.first_said_at desc, c.id desc
    ), sides as (
      select *, row_number() over (partition by stance_entity_id, stance order by first_said_at desc, id desc) as rank
      from latest where stance in ('bullish', 'bearish')
    )
    select id::text from sides where rank <= 6 and stance_entity_id in (
      select stance_entity_id from sides group by stance_entity_id having count(distinct stance) = 2
      order by max(first_said_at) desc limit 12
    )`);
  const claims = await claimsByIds(rows.map((row) => row.id));
  return pairViews(claims.flatMap((c) => voicePost(c) ?? []));
}
