create table stories (
  id            bigserial primary key,
  title         text not null,
  status        text not null default 'open' check (status in ('open', 'closed', 'merged')),
  merged_into   bigint references stories(id),
  opened_at     timestamptz not null,
  last_claim_at timestamptz not null,
  call_id       bigint references llm_calls(id),
  created_at    timestamptz not null default now(),
  check ((status = 'merged') = (merged_into is not null))
);

create table story_briefs (
  story_id    bigint not null references stories(id) on delete cascade,
  version     int not null,
  body        jsonb not null,
  claim_count int not null,
  call_id     bigint references llm_calls(id),
  created_at  timestamptz not null default now(),
  primary key (story_id, version)
);

create table story_moves (
  story_id      bigint not null references stories(id) on delete cascade,
  target        text not null,
  start_price   double precision not null check (start_price > 0),
  end_price     double precision not null check (end_price > 0),
  pct_move      double precision not null,
  benchmark     text not null,
  benchmark_pct double precision not null,
  data_source   text not null,
  label         text,
  computed_at   timestamptz not null default now(),
  primary key (story_id, target)
);

alter table edges drop constraint edges_rel_check,
  add constraint edges_rel_check check (rel in ('voices', 'supports', 'attacks', 'about', 'refers_to', 'evidenced_by', 'same_as', 're_report_of', 'alias_of', 'in_story'));

create unique index edges_one_story on edges (src_id) where rel = 'in_story' and retracted_at is null;
create index stories_open on stories (last_claim_at) where status = 'open';
