create table llm_calls (
  id             bigserial primary key,
  item_id        text references items,
  step           text not null,
  prompt_version text not null,
  model          text not null,
  input          text not null,
  output         jsonb,
  error          text,
  duration_ms    int,
  usage          jsonb,
  created_at     timestamptz not null default now()
);

create index llm_calls_item on llm_calls (item_id, step, prompt_version);

create table signals (
  id                bigserial primary key,
  item_id           text not null references items,
  call_id           bigint not null references llm_calls,
  statement         text not null,
  kind              text not null check (kind in ('announcement', 'metric', 'roadmap', 'opinion', 'fact')),
  polarity          text not null check (polarity in ('bullish', 'bearish', 'neutral', 'none')),
  specific          boolean not null,
  novel             boolean not null,
  major             boolean not null,
  speaker_entity_id text references entities,
  quote             text not null,
  quote_verified    boolean not null,
  status            text not null check (status in ('ok', 'unverified', 'duplicate')),
  created_at        timestamptz not null default now()
);

create index signals_item on signals (item_id);

create table signal_entities (
  signal_id bigint not null references signals,
  entity_id text not null references entities,
  role      text not null check (role in ('subject', 'mentioned')),
  primary key (signal_id, entity_id)
);

create index signal_entities_entity on signal_entities (entity_id);

create table labels (
  signal_id  bigint primary key references signals,
  show       boolean not null,
  major      boolean not null,
  duplicate  boolean not null default false,
  note       text,
  labeled_at timestamptz not null default now()
);
