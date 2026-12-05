-- Stage 6: events claims refer to, and trigram indexes for finding the same claim or passage across sources.
-- The opclasses live in pg_trgm's schema, which a per-schema test database leaves off the search_path.
select set_config('search_path', current_setting('search_path') || ', ' || extnamespace::regnamespace::text, true)
from pg_extension where extname = 'pg_trgm';
create table events (
  id         bigserial primary key,
  name       text not null,
  occurs_on  date not null,
  kind       text not null check (kind in ('scheduled', 'happened')),
  call_id    bigint references llm_calls,
  created_at timestamptz not null default now()
);
create unique index events_key on events (lower(name), occurs_on);
create index events_name_trgm on events using gin (name gin_trgm_ops);
create index claims_statement_trgm on claims using gin (statement gin_trgm_ops);
create index spans_text_trgm on spans using gin (text gin_trgm_ops);
create index claims_live_said on claims (first_said_at) where status = 'live';
