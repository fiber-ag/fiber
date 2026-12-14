-- First-class X pipeline schema: rich X metadata on items, native episodes.kind = 'x', and direct spans.item_id FK.

alter table items add column x_meta jsonb;

alter table episodes drop constraint episodes_kind_check;
alter table episodes add constraint episodes_kind_check
  check (kind in ('stream', 'article', 'post', 'x'));

update episodes e
set kind = 'x'
from sources s
where s.id = e.source_id
  and s.kind = 'x'
  and e.kind = 'article';

alter table spans add column item_id text references items(id) on delete set null;
create index spans_item_id on spans (item_id) where item_id is not null;

-- Backfill spans.item_id for existing X episodes using episode_items + exact body match.
update spans s
set item_id = matched.item_id
from (
  select distinct on (sp.id) sp.id as span_id, i.id as item_id
  from spans sp
  join episodes e on e.id = sp.episode_id and e.kind = 'x'
  join episode_items ei on ei.episode_id = sp.episode_id
  join items i on i.id = ei.item_id and i.body = sp.text
  where sp.item_id is null
  order by sp.id, abs(extract(epoch from (coalesce(i.published_at, i.ingested_at) - sp.said_at))), i.id
) matched
where s.id = matched.span_id;
