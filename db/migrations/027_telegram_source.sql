alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check check (kind in ('rss', 'stream', 'coingecko', 'treasury', 'telegram'));
