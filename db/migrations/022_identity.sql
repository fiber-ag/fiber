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

-- Why a claim's extraction is stale (its speaker link was retracted); null when it is not.
alter table claims add column reextract text;

create index edges_alias on edges (src_id) where rel = 'alias_of' and retracted_at is null;
