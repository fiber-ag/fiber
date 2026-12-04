-- Feed items stamped exactly 00:00:00 UTC are dates without times; moves measured from midnight were removed
-- from the job, and the ones already saved go too.
delete from signal_moves m
using signals s, items i, sources src
where m.signal_id = s.id and i.id = s.item_id and src.id = i.source_id
  and src.kind in ('rss', 'coingecko')
  and i.published_at = date_trunc('day', i.published_at at time zone 'UTC') at time zone 'UTC';
