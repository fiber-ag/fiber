-- Kept out of entities.meta because seed overwrites meta on every run.
create table entity_profiles (
  entity_id  text primary key references entities,
  source     text not null check (source in ('wikipedia', 'coingecko', 'none')),
  headline   text,
  summary    text,
  image_url  text,
  url        text,
  website    text,
  fetched_at timestamptz not null default now()
);
