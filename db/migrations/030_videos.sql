-- YouTube video path: a work queue of videos, a kind on each claim, and truth verdicts.
create table videos (
  video_id     text primary key,
  source_id    text not null references sources,
  title        text not null,
  published_at timestamptz,            -- upload time; the clock for said_at
  duration_s   int,
  live_replay  boolean not null default false,
  status       text not null default 'pending'
               check (status in ('pending', 'fetched', 'no_captions', 'blocked', 'error')),
  attempts     int not null default 0,
  error        text,
  session_id   uuid references stream_sessions,
  speaker_id   text references entities,   -- the title speaker, resolved at fetch time
  listed_at    timestamptz not null default now()
);

alter table claims
  add column kind text check (kind in ('prediction', 'fact', 'opinion')),
  add column draft_key text,
  add constraint claims_kind_prediction check (kind is null or ((kind = 'prediction') = (prediction is not null)));

create table claim_verdicts (
  id             bigserial primary key,
  claim_id       bigint not null references claims on delete cascade,
  verdict        text not null check (verdict in ('true', 'false', 'unresolved')),
  method         text not null check (method in ('price', 'agent', 'human')),
  evidence_url   text,
  evidence_quote text,
  reason         text not null,
  call_id        bigint references llm_calls,
  checked_at     timestamptz not null default now(),
  check (verdict = 'unresolved' or method <> 'agent' or (evidence_url is not null and evidence_quote is not null))
);

create index claim_verdicts_claim on claim_verdicts (claim_id, checked_at desc);

-- A claim is a video claim when its arguments call ran on a window of an episode whose stream session is a fetched video.
create view video_claims as
select c.id as claim_id, v.video_id, e.id as episode_id
from claims c
join llm_calls l on l.id = c.call_id and l.step = 'arguments' and l.subject_kind = 'window'
join episodes e on e.id::text = split_part(l.subject_id, ':', 1)
join videos v on v.session_id::text = e.stream_session_id;
