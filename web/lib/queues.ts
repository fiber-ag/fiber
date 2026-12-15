// The web app cannot import the pipeline (turbopack's root is web/), so each count below repeats the pending predicate
// of the stage that drains it. queues.test.ts fails when a prompt version or the story eligibility rule here drifts
// from src; the predicates themselves were checked against the src functions on the live database.
export const V = {
  gate: "gate-v3",
  stream: "stream-v4",
  video: "video-v4",
  review: "v4",
  videoReview: "v5",
  story: "v1",
  brief: "v4",
};
export const MIN_ARTICLE_CHARS = 300;
export const WINDOW_S = 180;
const TRIES = 3;
const STORY_SINCE_DAYS = 14;
const NEW_CLAIMS = 3;

// Mirrors ELIGIBLE_SQL in src/pipeline/stories.ts: claims the story desk will ever offer to a story.
export const ELIGIBLE_SQL = `(
  not (coalesce(c.target, '') in ('price', 'market-cap', 'volume') and c.certainty = 'certain' and c.prediction is null and c.condition is null)
  and not (coalesce(c.target, '') = 'flows' and c.certainty = 'certain' and coalesce(c.stance, 'neutral') = 'neutral'
           and not exists (select 1 from edges v where v.rel = 'voices' and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null))
  and not (c.certainty = 'certain' and c.prediction is null
           and c.statement ~* '(0x[0-9a-f]{4}|unknown (new )?(wallet|address)|anonymous wallet|whale wallet|\\ma (whale|hacker|trader)\\M|labeled address)')
  and (
    not exists (
    select 1 from edges ev join spans sp on sp.id = ev.dst_id::bigint
    where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.src_id = c.id::text and ev.retracted_at is null
      and sp.episode_id in (select id from short_episodes))
    or exists (
    select 1 from edges ev join spans sp on sp.id = ev.dst_id::bigint
    where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.src_id = c.id::text and ev.retracted_at is null
      and sp.episode_id not in (select id from short_episodes))
  )
)`;

const FINAL = `(s.status in ('stopped', 'error')
  or coalesce((select max(g.created_at) from stream_segments g where g.session_id = s.id) < now() - interval '10 minutes', true))`;

// src/pipeline/run.ts pendingWindows: closed windows of conversation turns with no arguments call since their newest label.
// A video window an older prompt version read waits only once a re-read of its video was asked for (REREAD_SQL).
const windows = (video: boolean) => `(select count(*) from episodes e join stream_sessions s on s.id::text = e.stream_session_id
  cross join lateral (
    select floor(sp.t0 / ${WINDOW_S})::int as bucket, coalesce(max(n.created_at), '-infinity'::timestamptz) as labelled_at
    from spans sp left join llm_calls n on n.id = sp.noise_call_id
    where sp.episode_id = e.id and sp.noise = 'conversation' group by 1) b
  where e.kind = 'stream'
    and e.stream_session_id ${video ? "" : "not "}in (select session_id::text from videos where session_id is not null)
    and not exists (
      select 1 from spans sp where sp.episode_id = e.id and floor(sp.t0 / ${WINDOW_S}) = b.bucket and sp.noise is null
        and (select count(*) from llm_calls c where c.step = 'noise' and c.subject_kind = 'span' and c.subject_id = sp.id::text) < ${TRIES})
    and (exists (select 1 from spans sp where sp.episode_id = e.id and sp.t0 >= (b.bucket + 1) * ${WINDOW_S}) or ${FINAL})
    and not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'window' and c.subject_id = e.id || ':' || b.bucket
      and c.prompt_version = '${video ? V.video : V.stream}' and c.error is null and c.created_at >= b.labelled_at)
    and (select count(*) from llm_calls c where c.step = 'arguments' and c.subject_kind = 'window' and c.subject_id = e.id || ':' || b.bucket
      and c.prompt_version = '${video ? V.video : V.stream}' and c.created_at >= b.labelled_at) < ${TRIES}
    ${video ? `and (not exists (select 1 from llm_calls c where c.step = 'arguments' and c.subject_kind = 'window' and c.subject_id = e.id || ':' || b.bucket
        and c.prompt_version like 'video-%' and c.prompt_version <> '${V.video}' and c.error is null)
      or exists (select 1 from videos v where v.session_id::text = e.stream_session_id and v.reread_version = '${V.video}'))` : ""})::int`;

// src/pipeline/review.ts reviewOnce: production arguments calls that filed a claim and have no review at this version.
const unreviewed = (video: boolean) => `(select count(*) from llm_calls c
  where c.step = 'arguments' and c.subject_kind = '${video ? "window" : "episode"}' and c.error is null
    and exists (select 1 from claims k ${video ? "join video_claims vc on vc.claim_id = k.id " : ""}where k.call_id = c.id and k.status <> 'retracted')
    and not exists (select 1 from llm_calls r where r.step = 'review' and r.subject_kind = 'call' and r.subject_id = c.id::text
      and r.prompt_version = '${video ? V.videoReview : V.review}' and r.error is null)
    and (select count(*) from llm_calls r where r.step = 'review' and r.subject_kind = 'call' and r.subject_id = c.id::text
      and r.prompt_version = '${video ? V.videoReview : V.review}') < ${TRIES})::int`;

// src/pipeline/episodes.ts SHORT_EPISODE_SQL, once per query: ELIGIBLE_SQL reads it.
export const SHORT_EPISODES = `short_episodes as materialized (select e.id from episodes e where (case
  when exists (select 1 from episode_items ei join items it on it.id = ei.item_id join sources so on so.id = it.source_id
               where ei.episode_id = e.id and so.kind in ('rss', 'coingecko'))
  then (select coalesce(sum(length(x.text)), 0) from spans x where x.episode_id = e.id) < ${MIN_ARTICLE_CHARS}
  else false end))`;

export const queuesSql = (maxAgeDays: number) => `with ${SHORT_EPISODES}
select
  -- src/videos/links.ts PLAN_VIDEOS_SQL: links waiting for the stream box
  (select count(*) from videos where status = 'pending' or (status = 'error' and attempts < ${TRIES}))::int as videos,
  -- src/gate.ts gateUntriaged
  (select count(*) from items i join sources s on s.id = i.source_id
     where i.triage = 'out' and i.story_of is null
       and (
         s.kind in ('rss', 'coingecko')
         or (
           s.kind = 'x'
           and length(btrim(i.body)) >= 40
           and (
             coalesce(i.likes, 0) >= 20
             or exists (select 1 from x_accounts xa where xa.handle = i.x_handle and xa.origin in ('seed', 'owner') and xa.status <> 'removed')
           )
         )
       )
       and i.published_at is not null
       and i.published_at > now() - interval '${maxAgeDays} days'
       and not exists (select 1 from llm_calls c where c.item_id = i.id and c.step = 'gate' and c.prompt_version = '${V.gate}' and c.error is null)
       and (select count(*) from llm_calls c where c.item_id = i.id and c.step = 'gate' and c.prompt_version = '${V.gate}' and c.error is not null) < ${TRIES})::int as gate,
  -- src/images.ts fetchArticleText
  (select count(*) from items i join sources src on src.id = i.source_id
     where i.triage = 'in' and i.story_of is null and i.stream_session_id is null
       and i.image_checked_at is null and src.kind in ('rss', 'coingecko')
       and length(coalesce(i.article_text, i.body)) < ${MIN_ARTICLE_CHARS}
       and coalesce(i.published_at, i.ingested_at) > now() - interval '${maxAgeDays} days')::int as full_text,
  (select count(*) from spans s join episodes e on e.id = s.episode_id where e.kind = 'stream' and s.noise is null
     and (select count(*) from llm_calls c where c.step = 'noise' and c.subject_kind = 'span' and c.subject_id = s.id::text) < ${TRIES})::int as noise,
  ${windows(false)} as live_windows,
  ${windows(true)} as video_windows,
  -- src/pipeline/stories.ts pendingStoryClaims, first offers only: a claim answered none is re-offered when a later story fits.
  (select count(*) from claims c
     where c.status = 'live' and c.first_said_at >= now() - interval '${STORY_SINCE_DAYS} days' and ${ELIGIBLE_SQL}
       and not exists (select 1 from edges e where e.rel = 'in_story' and e.src_id = c.id::text and e.retracted_at is null)
       and not exists (select 1 from llm_calls l where l.step = 'story' and l.subject_kind = 'claim' and l.subject_id = c.id::text
         and l.prompt_version = '${V.story}' and l.error is null)
       and (select count(*) from llm_calls l where l.step = 'story' and l.subject_kind = 'claim' and l.subject_id = c.id::text
         and l.prompt_version = '${V.story}' and l.error is not null) < ${TRIES})::int as stories,
  -- src/pipeline/brief.ts pendingStories
  (select count(*) from stories s
     cross join lateral (
       select count(*) from edges e join claims c on c.id::text = e.src_id and c.status = 'live'
       where e.rel = 'in_story' and e.dst_kind = 'story' and e.dst_id = s.id::text and e.retracted_at is null) n
     left join lateral (
       select b.claim_count, l.prompt_version from story_briefs b left join llm_calls l on l.id = b.call_id
       where b.story_id = s.id order by b.version desc limit 1) last on true
     where s.status <> 'merged'
       and (n.count - coalesce(last.claim_count, 0) >= ${NEW_CLAIMS}
            or (s.status = 'open' and last.claim_count is not null and n.count >= ${NEW_CLAIMS} and last.prompt_version is distinct from '${V.brief}'))
       and not exists (select 1 from llm_calls l where l.step = 'story-brief' and l.subject_kind = 'story' and l.subject_id = s.id || '@' || n.count
                       and l.prompt_version = '${V.brief}' and l.error is null)
       and (select count(*) from llm_calls l where l.step = 'story-brief' and l.subject_kind = 'story' and l.subject_id = s.id || '@' || n.count
            and l.prompt_version = '${V.brief}' and l.error is not null) < ${TRIES})::int as briefs,
  ${unreviewed(false)} as review,
  ${unreviewed(true)} as video_review,
  -- src/verdicts/run.ts dueClaims
  (select count(*) from claims c
     left join video_claims vc on vc.claim_id = c.id
     join claim_reviews r on r.claim_id = c.id and r.passed
     join lateral (
       select e.meta from edges e
       join edges v on v.rel = 'voices' and v.src_kind = 'entity' and v.src_id = e.meta->>'speaker_id'
         and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null and not (v.meta ? 'merged_from')
       where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = c.id::text and e.retracted_at is null
         and not (e.meta ? 'merged_from')
         and (vc.claim_id is null or (e.meta->>'attribution' = 'primary' and e.meta->>'speaker_source' is not null))
       order by e.id limit 1) ev on true
     where c.status <> 'retracted'
       and not exists (select 1 from claim_verdicts x where x.claim_id = c.id)
       and (select count(*) from llm_calls l where l.step = 'verdict' and l.subject_kind = 'claim' and l.subject_id = c.id::text and l.error is not null)
         + (select count(*) from verdict_failures f where f.claim_id = c.id) < ${TRIES}
       and c.kind = 'prediction' and c.target_time < (now() at time zone 'utc')::date)::int as verdicts,
  (select count(*) from proposals where status = 'pending')::int as clean`;

export type QueueRow = { id: string; stage: string; waiting: number; drains: string };
export type QueueCounts = Record<"videos" | "gate" | "full_text" | "noise" | "live_windows" | "video_windows" | "stories" | "briefs" | "review" | "video_review" | "verdicts" | "clean", number>;

/** What each stage still has to do, in pipeline order. `articles` is the arguments backlog monitor() already counts. */
export function queueRows(q: QueueCounts, articles: number, maxAgeDays: number): QueueRow[] {
  return [
    { id: "videos", stage: "Video runs", waiting: q.videos, drains: "the GPU box, in the slots live streams leave free" },
    { id: "gate", stage: "Gate", waiting: q.gate, drains: `pipeline pass, 6 at a time; articles from the last ${maxAgeDays} days` },
    { id: "full_text", stage: "Full text", waiting: q.full_text, drains: "pipeline pass" },
    { id: "noise", stage: "Noise labels", waiting: q.noise, drains: "pipeline pass" },
    { id: "articles", stage: "Arguments · articles", waiting: articles, drains: "pipeline pass; listed below" },
    { id: "live_windows", stage: "Arguments · stream windows", waiting: q.live_windows, drains: "pipeline pass" },
    { id: "video_windows", stage: "Arguments · video windows", waiting: q.video_windows, drains: "pipeline pass" },
    { id: "stories", stage: "Story filing", waiting: q.stories, drains: "after each pipeline pass, once no article waits" },
    { id: "briefs", stage: "Story briefs", waiting: q.briefs, drains: `after story filing; a brief per ${NEW_CLAIMS} new claims` },
    { id: "review", stage: "Review · articles", waiting: q.review, drains: "review loop, all pending each hour" },
    { id: "video_review", stage: "Review · videos", waiting: q.video_review, drains: "videos service, each hour" },
    { id: "verdicts", stage: "Verdicts", waiting: q.verdicts, drains: "videos service, after review" },
    { id: "clean", stage: "Cleaning proposals", waiting: q.clean, drains: "a person approves or drops them" },
  ];
}
