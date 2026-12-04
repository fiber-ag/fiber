create table signal_markets (
  signal_id      bigint not null references signals(id) on delete cascade,
  target         text not null,
  direction      text not null check (direction in ('up', 'down', 'neutral')),
  prompt_version text not null,
  primary key (signal_id, target)
);

create index signal_markets_target on signal_markets (target);
