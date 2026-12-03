create table entities (
  id         text primary key,
  type       text not null check (type in ('asset', 'person', 'org')),
  name       text not null,
  meta       jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create table entity_aliases (
  entity_id text not null references entities,
  alias     text not null,
  mode      text not null check (mode in ('word_ci', 'exact_cs')),
  primary key (entity_id, alias)
);

create table sources (
  id   text primary key,
  kind text not null check (kind in ('rss')),
  url  text not null,
  tier smallint not null
);

create table items (
  id           text primary key,
  source_id    text not null references sources,
  url          text not null,
  title        text not null,
  body         text not null,
  published_at timestamptz,
  ingested_at  timestamptz not null default now(),
  triage       text not null check (triage in ('in', 'out'))
);

create index items_ingested_at on items (ingested_at);

create table item_mentions (
  item_id   text not null references items,
  entity_id text not null references entities,
  alias     text not null,
  primary key (item_id, entity_id)
);

create index item_mentions_entity on item_mentions (entity_id);
