alter table stream_sessions add column stop_requested boolean not null default false;

-- The GPU box's last sync: its health and the live sources it refused, so status can say why one is not transcribed.
create table speech_host (
  id      int primary key check (id = 1),
  health  jsonb not null,
  seen_at timestamptz not null
);
