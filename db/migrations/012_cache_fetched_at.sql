-- computeMoves prunes old cache rows and reads category snapshots by fetch time.
create index coingecko_cache_fetched_at on coingecko_cache (fetched_at);
