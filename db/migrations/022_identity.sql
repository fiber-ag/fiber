-- Phase 4: identity memory. Voice embeddings per stream session, voiceprints per person, and revisions for every
-- identity edit (phase 6's cleaning agent writes the same table).
create table session_voices (
  session_id    uuid not null references stream_sessions,
  label         text not null,
  embedding     real[] not null,
  n             int not null,
  -- [{person_id, name, similarity}] from matchVoices when the best voiceprint is weak; null when none.
  candidates    jsonb,
  asked_call_id bigint references llm_calls,
  updated_at    timestamptz not null default now(),
  primary key (session_id, label)
);

-- Built only from links the transcript or a person evidenced, never from a voiceprint match.
create table voiceprints (
  id         bigserial primary key,
  person_id  text not null references entities,
  embedding  real[] not null,
  session    uuid not null references stream_sessions,
  label      text not null,
  n          int not null,
  created_at timestamptz not null default now(),
  unique (person_id, session)
);

create table revisions (
  id           bigserial primary key,
  target_table text not null,
  target_id    text not null,
  before       jsonb,
  after        jsonb,
  actor        text not null,
  call_id      bigint references llm_calls,
  reason       text not null,
  created_at   timestamptz not null default now(),
  undone_at    timestamptz
);
create index revisions_target on revisions (target_table, target_id);

alter table stream_speakers
  add column confidence   real check (confidence between 0 and 1),
  add column method       text check (method in ('transcript', 'voiceprint', 'agent+voiceprint', 'human')),
  add column retracted_at timestamptz;
-- Links made before this migration were named from the transcript, at phase 2's fixed confidences.
update stream_speakers ss set method = 'transcript', confidence = case when e.meta->>'origin' = 'speaker' then 0.7 else 0.9 end
from entities e where e.id = ss.entity_id;

-- Why a claim's extraction is stale (its speaker link was retracted); null when it is not.
alter table claims add column reextract text;

create index edges_alias on edges (src_id) where rel = 'alias_of' and retracted_at is null;

-- Each aliased entity to the end of its alias_of chain (at most 10 hops; addAlias refuses cycles).
create view entity_canonical as
with recursive chain (id, canonical, depth) as (
  select src_id, dst_id, 1 from edges where rel = 'alias_of' and src_kind = 'entity' and retracted_at is null
  union all
  select c.id, e.dst_id, c.depth + 1 from chain c
  join edges e on e.src_id = c.canonical and e.rel = 'alias_of' and e.src_kind = 'entity' and e.retracted_at is null
  where c.depth < 10
)
select distinct on (id) id, canonical from chain order by id, depth desc;
