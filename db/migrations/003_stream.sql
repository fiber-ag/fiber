alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check check (kind in ('rss', 'stream'));

create table stream_sessions (
  id         uuid primary key default gen_random_uuid(),
  source_id  text not null references sources,
  video_id   text not null,
  started_at timestamptz,
  status     text not null check (status in ('starting', 'live', 'stopped', 'error')),
  error      text,
  asr_model  text,
  created_at timestamptz not null default now()
);

create table stream_segments (
  id         bigserial primary key,
  session_id uuid not null references stream_sessions,
  t0         double precision not null,
  t1         double precision not null,
  text       text not null,
  windowed   boolean not null default false,
  created_at timestamptz not null default now()
);

create index stream_segments_pending on stream_segments (session_id, t0) where not windowed;
