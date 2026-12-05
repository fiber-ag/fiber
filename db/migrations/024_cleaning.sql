-- Phase 6: the cleaning agent. Every revision names its typed edit, so one undo can dispatch on it, and every edit the
-- agent proposes is kept with its status: applied, dropped by a code check (with reasons), or held for a person.
alter table revisions add column edit text;
update revisions set edit = case when target_table = 'stream_speakers' then 'retract_speaker' when after is null then 'retract_alias' else 'add_alias' end;
alter table revisions alter column edit set not null;

create table proposals (
  id          bigserial primary key,
  call_id     bigint not null references llm_calls,
  edit        text not null,
  args        jsonb not null,
  reason      text not null,
  status      text not null check (status in ('applied', 'dropped', 'pending', 'rejected')),
  dropped     text[] not null default '{}',
  revision_id bigint references revisions,
  decided_by  text,
  created_at  timestamptz not null default now(),
  decided_at  timestamptz
);
create index proposals_status on proposals (status);
