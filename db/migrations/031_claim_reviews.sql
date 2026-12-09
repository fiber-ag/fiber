-- The review verdict for each claim: the claim's own element of the newest successful review of its arguments call.
create view claim_reviews as
select c.id as claim_id, r.prompt_version as review_version, v.verdict,
       not exists (select 1 from jsonb_each(v.verdict) e where e.value = 'false'::jsonb) as passed
from claims c
join lateral (
  select l.prompt_version, l.output from llm_calls l
  where l.step = 'review' and l.subject_kind = 'call' and l.subject_id = c.call_id::text and l.error is null
  order by l.prompt_version desc, l.id desc limit 1
) r on true
join lateral (
  select x as verdict from jsonb_array_elements(r.output->'reviews') x where x->>'key' = c.draft_key limit 1
) v on true;
