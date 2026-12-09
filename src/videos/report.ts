import type { Db } from '../db/pool.ts';
import { CRITERIA, type Criterion } from '../pipeline/review.ts';

export type VideoReport = {
  videosByStatus: Record<string, number>;
  fetchedHours: number;
  claims: number;
  claimsByKind: Record<string, number>;
  claimsPerHourByKind: Record<string, number | null>;
  reviewedClaims: number;
  reviewPassRate: number | null;
  reviewPassByCriterion: Partial<Record<Criterion, number>>;
  knownSpeakerClaims: number;
  knownSpeakerShare: number | null;
  extractionCostUsd: number;
  extractionCostByStep: { noise: number; arguments: number; review: number };
  extractionCostPerHour: number | null;
  verdictCostUsd: number;
  verdicts: { true: number; false: number; unresolved: number };
};

export type Report = VideoReport;

// Summarizes the video pipeline: queue status, fetched hours, claim yield by kind, review pass rates,
// speaker coverage, extraction vs verdict spend, and the latest verdict spread.
export async function videosReport(db: Db): Promise<Report> {
  const statusRows = (await db.query(
    `select status, count(*)::int as n from videos group by status order by status`,
  )).rows as { status: string; n: number }[];
  const videosByStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n]));

  const fetchedHours: number = (await db.query(
    `select coalesce(sum(coalesce(v.duration_s, seg.max_t1, 0)), 0)::float8 / 3600 as hours
     from videos v
     left join lateral (
       select max(s.t1) as max_t1 from stream_segments s where s.session_id = v.session_id
     ) seg on v.duration_s is null and v.session_id is not null
     where v.status = 'fetched'`,
  )).rows[0].hours;

  const claimRows = (await db.query(
    `select coalesce(c.kind, 'unknown') as kind, count(*)::int as n,
            count(*) filter (where exists (
              select 1 from edges e
              join edges vo on vo.rel = 'voices' and vo.src_kind = 'entity' and vo.src_id = e.meta->>'speaker_id'
                and vo.dst_kind = 'claim' and vo.dst_id = c.id::text and vo.retracted_at is null and not (vo.meta ? 'merged_from')
              where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = c.id::text and e.retracted_at is null
                and not (e.meta ? 'merged_from') and e.meta->>'attribution' = 'primary' and e.meta->>'speaker_source' is not null
            ))::int as known_speaker
     from video_claims vc
     join claims c on c.id = vc.claim_id
     where c.status <> 'retracted'
     group by 1 order by 1`,
  )).rows as { kind: string; n: number; known_speaker: number }[];

  const claims = claimRows.reduce((a, r) => a + r.n, 0);
  const knownSpeakerClaims = claimRows.reduce((a, r) => a + r.known_speaker, 0);
  const claimsByKind = Object.fromEntries(claimRows.map((r) => [r.kind, r.n]));
  const claimsPerHourByKind = Object.fromEntries(claimRows.map((r) => [r.kind, fetchedHours > 0 ? r.n / fetchedHours : null]));

  const reviewRows = (await db.query(
    `select cr.verdict, cr.passed
     from video_claims vc
     join claims c on c.id = vc.claim_id
     join claim_reviews cr on cr.claim_id = c.id
     where c.status <> 'retracted'`,
  )).rows as { verdict: Record<string, unknown>; passed: boolean }[];

  const reviewedClaims = reviewRows.length;
  const reviewPassRate = reviewedClaims > 0 ? reviewRows.filter((r) => r.passed).length / reviewedClaims : null;
  const reviewPassByCriterion: Partial<Record<Criterion, number>> = {};
  for (const criterion of CRITERIA) {
    const scored = reviewRows.filter((r) => typeof r.verdict?.[criterion] === 'boolean');
    if (scored.length > 0) reviewPassByCriterion[criterion] = scored.filter((r) => r.verdict[criterion] === true).length / scored.length;
  }

  const extRows = (await db.query(
    `with video_episodes as (
       select e.id from episodes e join videos v on v.session_id::text = e.stream_session_id
     ),
     video_arg_calls as (
       select c.id from llm_calls c
       join video_episodes ve on ve.id::text = split_part(c.subject_id, ':', 1)
       where c.step = 'arguments' and c.subject_kind = 'window'
     )
     select c.step, coalesce(sum((c.usage->>'cost_usd')::float8), 0)::float8 as cost
     from llm_calls c
     where (c.step = 'noise' and c.subject_kind = 'span' and exists (
              select 1 from spans s join video_episodes ve on ve.id = s.episode_id where s.id::text = c.subject_id))
        or (c.step = 'arguments' and c.id in (select id from video_arg_calls))
        or (c.step = 'review' and c.subject_kind = 'call' and c.subject_id in (select id::text from video_arg_calls))
     group by c.step`,
  )).rows as { step: 'noise' | 'arguments' | 'review'; cost: number }[];

  const extractionCostByStep = { noise: 0, arguments: 0, review: 0 };
  for (const r of extRows) extractionCostByStep[r.step] = r.cost;
  const extractionCostUsd = extractionCostByStep.noise + extractionCostByStep.arguments + extractionCostByStep.review;

  const verdictCostUsd: number = (await db.query(
    `select coalesce(sum((usage->>'cost_usd')::float8), 0)::float8 as cost
     from llm_calls where step = 'verdict' and subject_kind is distinct from 'eval'`,
  )).rows[0].cost;

  const verdictRows = (await db.query(
    `select lv.verdict, count(*)::int as n
     from video_claims vc
     join claims c on c.id = vc.claim_id
     join lateral (
       select v.verdict from claim_verdicts v where v.claim_id = c.id order by v.checked_at desc, v.id desc limit 1
     ) lv on true
     where c.status <> 'retracted'
     group by lv.verdict order by lv.verdict`,
  )).rows as { verdict: 'true' | 'false' | 'unresolved'; n: number }[];
  const verdicts = { true: 0, false: 0, unresolved: 0 };
  for (const r of verdictRows) verdicts[r.verdict] = r.n;

  return {
    videosByStatus,
    fetchedHours,
    claims,
    claimsByKind,
    claimsPerHourByKind,
    reviewedClaims,
    reviewPassRate,
    reviewPassByCriterion,
    knownSpeakerClaims,
    knownSpeakerShare: claims > 0 ? knownSpeakerClaims / claims : null,
    extractionCostUsd,
    extractionCostByStep,
    extractionCostPerHour: fetchedHours > 0 ? extractionCostUsd / fetchedHours : null,
    verdictCostUsd,
    verdicts,
  };
}

const pct = (v: number | null) => (v === null ? '-' : `${(v * 100).toFixed(1)}%`);

export function formatVideosReport(r: Report): string {
  const totalVideos = Object.values(r.videosByStatus).reduce((a, n) => a + n, 0);
  const statuses = Object.entries(r.videosByStatus).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const totalClaimsRate = r.fetchedHours > 0 ? `${(r.claims / r.fetchedHours).toFixed(2)}/h` : '-';
  const lines = [
    `videos: ${statuses} (${totalVideos} total)`,
    `hours fetched: ${r.fetchedHours.toFixed(2)} h`,
    `claims: ${r.claims} total (${totalClaimsRate})`,
    ...Object.entries(r.claimsByKind).map(([k, n]) => {
      const rate = r.claimsPerHourByKind[k];
      return `  ${k.padEnd(12)} ${String(n).padStart(5)}  (${rate === null ? '-' : `${rate.toFixed(2)}/h`})`;
    }),
    `review pass (${r.reviewedClaims} reviewed): overall ${pct(r.reviewPassRate)}`,
    ...CRITERIA.filter((c) => r.reviewPassByCriterion[c] !== undefined)
      .map((c) => `  ${c.padEnd(12)} ${pct(r.reviewPassByCriterion[c] ?? null)}`),
    `known speaker: ${r.knownSpeakerClaims}/${r.claims} (${pct(r.knownSpeakerShare)})`,
    `extraction cost: $${r.extractionCostUsd.toFixed(4)} (${r.extractionCostPerHour === null ? '-' : `$${r.extractionCostPerHour.toFixed(4)}/h`})  `
      + `[noise $${r.extractionCostByStep.noise.toFixed(4)}, arguments $${r.extractionCostByStep.arguments.toFixed(4)}, review $${r.extractionCostByStep.review.toFixed(4)}]`,
    `verdict cost: $${r.verdictCostUsd.toFixed(4)}`,
    `verdicts: true ${r.verdicts.true}, false ${r.verdicts.false}, unresolved ${r.verdicts.unresolved} (${r.verdicts.true + r.verdicts.false + r.verdicts.unresolved} total)`,
  ];
  return lines.join('\n');
}
