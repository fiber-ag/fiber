create table x_accounts (
  handle        text primary key,
  name          text,
  followers     int,
  entity_id     text references entities,
  origin        text not null check (origin in ('seed', 'auto', 'owner')),
  status        text not null default 'active' check (status in ('active', 'dormant', 'removed')),
  added_at      timestamptz not null default now(),
  added_reason  text,
  newest_at     timestamptz,
  backfilled_to timestamptz,
  read_at       timestamptz
);

create table x_authors (
  handle     text primary key,
  name       text,
  followers  int,
  automated  boolean,
  created_at timestamptz,
  seen_at    timestamptz not null default now()
);

create table x_usage_checks (
  checked_at    timestamptz primary key default now(),
  cycle_start   timestamptz,
  actual_usd    numeric,
  estimated_usd numeric,
  warning       text
);

alter table items add column x_handle text;
alter table items add column likes int;
create index items_x_handle on items (x_handle) where x_handle is not null;

-- Seed the crowd from existing followed people, keeping their legacy x_cursors (table left in place).
insert into x_accounts (handle, name, entity_id, origin, newest_at, backfilled_to, read_at)
select
  lower(regexp_replace(btrim(e.meta->>'x_handle'), '^@', '')) as handle,
  e.name,
  e.id,
  'seed',
  c.newest_at,
  c.backfilled_to,
  c.read_at
from entities e
left join x_cursors c on c.entity_id = e.id
where e.type = 'person'
  and e.meta->>'follow' = 'true'
  and lower(regexp_replace(btrim(coalesce(e.meta->>'x_handle', '')), '^@', '')) ~ '^[a-z0-9_]{1,15}$'
order by c.newest_at desc nulls last, e.id asc
on conflict (handle) do nothing;

-- Fill x_handle for existing X posts from their URL.
update items i
set x_handle = lower((regexp_match(i.url, '^https?://(?:x|twitter)\.com/([^/]+)/status/', 'i'))[1])
from sources s
where s.id = i.source_id
  and s.kind = 'x'
  and i.x_handle is null
  and i.url ~* '^https?://(?:x|twitter)\.com/[^/]+/status/';

-- Backfill estimated cost on legacy x_runs rows at $0.16 per 1,000 items.
update x_runs
set cost_usd = items * 0.16 / 1000
where cost_usd is null;
