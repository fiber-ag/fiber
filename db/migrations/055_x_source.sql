-- X posts are filed under source 'x'. Deploys migrate but never seed the registry, so a database
-- seeded before registry/sources.json gained 'x' rejects every X insert on items_source_id_fkey.
insert into sources (id, kind, url, tier) values ('x', 'x', 'https://x.com', 2)
  on conflict (id) do nothing;
