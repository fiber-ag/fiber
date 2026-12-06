-- A profile a person pinned by hand (photo, headline, link); enrichment never overwrites it.
alter table entity_profiles drop constraint entity_profiles_source_check;
alter table entity_profiles add constraint entity_profiles_source_check check (source in ('wikipedia', 'coingecko', 'stream', 'manual', 'none'));
