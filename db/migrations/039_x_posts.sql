alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check
  check (kind in ('rss', 'stream', 'coingecko', 'treasury', 'telegram', 'x'));

alter table items add column author_id text references entities;

create table x_cursors (
  entity_id text primary key references entities,
  newest_at timestamptz not null,
  read_at   timestamptz not null default now()
);

create table x_runs (
  id         bigserial primary key,
  started_at timestamptz not null default now(),
  actor      text not null,
  handles    text[] not null,
  since      timestamptz not null,
  items      int not null default 0,
  cost_usd   numeric,
  error      text
);
