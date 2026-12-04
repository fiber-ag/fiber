create table stream_speakers (
  session_id uuid not null references stream_sessions,
  label      text not null,
  name       text not null,
  role       text,
  entity_id  text references entities,
  evidence   text not null,
  call_id    bigint references llm_calls,
  updated_at timestamptz not null default now(),
  primary key (session_id, label)
);

alter table stream_sessions add column named_seq bigint not null default 0;

alter table items add column stream_session_id uuid references stream_sessions;

-- Sessions of one source do not overlap, so a window item belongs to the last session of its source that
-- started at or before the item. published_at is started_at plus the window offset at millisecond precision,
-- so the first window can sit a few microseconds before started_at.
update items i set stream_session_id = s.id
from (
  select id, source_id, started_at,
         lead(started_at) over (partition by source_id order by started_at) as next_started_at
  from stream_sessions where started_at is not null
) s
where i.source_id = s.source_id
  and i.published_at >= s.started_at - interval '1 second'
  and (s.next_started_at is null or i.published_at < s.next_started_at - interval '1 second');

alter table signals add column speaker_label text;
