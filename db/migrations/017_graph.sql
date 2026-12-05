alter table entities drop constraint entities_type_check;
alter table entities add constraint entities_type_check check (type in ('asset', 'person', 'org', 'topic'));

create extension if not exists pg_trgm;

create table episodes (
  id                bigserial primary key,
  source_id         text not null references sources,
  kind              text not null check (kind in ('stream', 'article', 'post')),
  url               text not null,
  title             text not null,
  published_at      timestamptz,
  stream_session_id text,
  created_at        timestamptz not null default now()
);

create table episode_items (
  episode_id bigint not null references episodes on delete cascade,
  item_id    text not null unique references items
);

create table spans (
  id          bigserial primary key,
  episode_id  bigint not null references episodes on delete cascade,
  ord         int not null,
  text        text not null,
  char_start  int not null,
  char_end    int not null,
  t0          double precision,
  t1          double precision,
  said_at     timestamptz not null,
  voice_label text,
  person_id   text references entities,
  noise       text check (noise in ('conversation', 'promo', 'prompting', 'replay', 'other')),
  unique (episode_id, ord)
);

create table span_mentions (
  span_id   bigint not null references spans on delete cascade,
  entity_id text not null references entities,
  alias     text not null,
  primary key (span_id, entity_id)
);

create table claims (
  id            bigserial primary key,
  statement     text not null,
  stance        text not null check (stance in ('bullish', 'bearish', 'neutral')),
  certainty     text not null check (certainty in ('certain', 'likely', 'possible')),
  condition     text,
  target        text,
  prediction    jsonb check (prediction is null or prediction->>'type' in ('price', 'event')),
  target_time   date,
  first_said_at timestamptz not null,
  status        text not null default 'live' check (status in ('live', 'merged', 'retracted')),
  call_id       bigint references llm_calls,
  created_at    timestamptz not null default now()
);

create table edges (
  id           bigserial primary key,
  src_kind     text not null,
  src_id       text not null,
  rel          text not null check (rel in ('voices', 'supports', 'attacks', 'about', 'refers_to', 'evidenced_by', 'same_as', 're_report_of', 'alias_of')),
  dst_kind     text not null,
  dst_id       text not null,
  confidence   real,
  meta         jsonb not null default '{}',
  call_id      bigint references llm_calls,
  created_at   timestamptz not null default now(),
  retracted_at timestamptz
);

create unique index edges_active on edges (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null;
create index edges_by_dst on edges (dst_kind, dst_id, rel);
create index edges_by_src on edges (src_kind, src_id, rel);

create table claim_moves (
  claim_id      bigint not null references claims(id) on delete cascade,
  target        text not null,
  "window"      text not null check ("window" in ('15m', '1h', '24h', '7d')),
  start_price   double precision not null check (start_price > 0),
  end_price     double precision not null check (end_price > 0),
  pct_move      double precision not null,
  benchmark     text not null,
  benchmark_pct double precision not null,
  data_source   text not null check (data_source = 'coins' or data_source like 'onchain:%'),
  via           text,
  primary key (claim_id, target, "window")
);

alter table llm_calls add column subject_kind text, add column subject_id text;
create index llm_calls_subject on llm_calls (step, subject_kind, subject_id, prompt_version);
