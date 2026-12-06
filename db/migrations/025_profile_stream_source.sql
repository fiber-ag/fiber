-- A person no reference source knows gets a profile built from the broadcast that introduced them.
alter table entity_profiles drop constraint entity_profiles_source_check;
alter table entity_profiles add constraint entity_profiles_source_check check (source in ('wikipedia', 'coingecko', 'stream', 'none'));
