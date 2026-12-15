-- Each person's latest live stance on each instrument, kept when said in the 30 days before the newest stance on record.
-- The compare page and the debate agent both read it, so they always agree on who is in a debate.
create view debate_voices as
with latest as (
  select distinct on (c.stance_entity_id, v.src_id) c.id, c.first_said_at, c.stance_entity_id as topic, c.stance
  from claims c join edges v on v.dst_id = c.id::text and v.rel = 'voices' and v.retracted_at is null
  join entities p on p.id = v.src_id and p.type = 'person'
  where c.status = 'live' and c.kind in ('opinion', 'prediction') and c.stance_entity_id is not null
    and not exists (select 1 from edges s where s.rel = 'voices' and s.dst_id = v.dst_id and s.retracted_at is null and s.src_id <> v.src_id)
  order by c.stance_entity_id, v.src_id, c.first_said_at desc, c.id desc
)
select id, topic, stance, first_said_at
from (select *, max(first_said_at) over () as newest from latest where stance in ('bullish', 'bearish')) l
where first_said_at > newest - interval '30 days';

-- body: { arguments: [{ title, bullish, bearish, claims: [claim id] }] }, the sub-questions a topic's voices argue over.
create table topic_debates (
  topic      text not null,
  version    int not null,
  body       jsonb not null,
  call_id    bigint references llm_calls(id),
  created_at timestamptz not null default now(),
  primary key (topic, version)
);
