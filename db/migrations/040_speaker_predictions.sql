-- Predictions from every first-hand source (video, X post, article) with their speaker, latest verdict and whether they count toward a hit rate.
create view speaker_predictions as
select c.id as claim_id, c.statement, ev.quote, vc.video_id, ev.t0, c.target_time,
       coalesce(
         c.prediction->>'resolves_if',
         case when c.prediction->>'type' = 'price' and c.prediction#>>'{threshold,value}' is not null then
           concat_ws(' ', coalesce(a.name, c.prediction->>'asset'),
             case c.prediction#>>'{threshold,direction}' when 'up' then 'above' else 'below' end,
             c.prediction#>>'{threshold,value}', c.prediction#>>'{threshold,unit}',
             'by ' || c.target_time::text)
         end) as resolves_if,
       sp.speaker_id, sp.name as speaker_name,
       lv.verdict, lv.reason as verdict_reason,
       case
         when vc.claim_id is not null then coalesce(cr.passed, false) and sp.speaker_id is not null
         else sp.speaker_id is not null
       end as counts,
       case
         when vc.claim_id is not null then 'video'
         when coalesce(xk.is_x, false) then 'x'
         else 'article'
       end as source_kind
from claims c
left join video_claims vc on vc.claim_id = c.id
left join entities a on a.id = c.prediction->>'asset'
left join lateral (
  select exists (
    select 1 from edges e
    where e.src_kind = 'claim' and e.src_id = c.id::text and e.rel = 'evidenced_by' and e.dst_kind = 'span'
      and e.retracted_at is null and not (e.meta ? 'merged_from')
      and e.meta->>'attribution' = 'primary' and e.meta->>'speaker_source' = 'author'
  ) as is_x
) xk on vc.claim_id is null
-- Only the claim's own primary evidence names its speaker: edges a merge copied in (meta merged_from) were judged for another claim.
left join lateral (
  select e.id as edge_id, p.id as speaker_id, p.name
  from edges e
  join edges vo on vo.src_kind = 'entity' and vo.src_id = e.meta->>'speaker_id' and vo.rel = 'voices'
                and vo.dst_kind = 'claim' and vo.dst_id = c.id::text and vo.retracted_at is null and not (vo.meta ? 'merged_from')
  join entities p on p.id = e.meta->>'speaker_id'
  where e.src_kind = 'claim' and e.src_id = c.id::text and e.rel = 'evidenced_by' and e.dst_kind = 'span'
    and e.retracted_at is null and not (e.meta ? 'merged_from')
    and e.meta->>'attribution' = 'primary'
    and (
      (vc.claim_id is not null and e.meta->>'speaker_source' is not null)
      or (vc.claim_id is null and coalesce(xk.is_x, false) and e.meta->>'speaker_source' = 'author')
      or (vc.claim_id is null and not coalesce(xk.is_x, false))
    )
  order by e.id limit 1
) sp on true
-- The quote and t0 come from the speaker's edge, else from the claim's own first evidence.
left join lateral (
  select e.meta->>'quote' as quote, floor(s.t0)::int as t0
  from edges e join spans s on s.id::text = e.dst_id
  where e.src_kind = 'claim' and e.src_id = c.id::text and e.rel = 'evidenced_by' and e.dst_kind = 'span' and e.retracted_at is null
  order by coalesce(e.id = sp.edge_id, false) desc, e.meta ? 'merged_from', e.id limit 1
) ev on true
left join lateral (
  select v.verdict, v.reason from claim_verdicts v where v.claim_id = c.id order by v.checked_at desc, v.id desc limit 1
) lv on true
left join claim_reviews cr on cr.claim_id = c.id
where c.kind = 'prediction' and c.status <> 'retracted';

create or replace view speaker_hit_rates as
select speaker_id,
       count(*) filter (where verdict in ('true', 'false'))::int as settled,
       count(*) filter (where verdict = 'true')::int as hits,
       count(*) filter (where verdict = 'unresolved')::int as unresolved,
       count(*) filter (where verdict is null)::int as open
from speaker_predictions
where counts
group by speaker_id;
