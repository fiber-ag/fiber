create table signal_moves (
  signal_id       bigint not null references signals(id) on delete cascade,
  target          text not null,
  "window"        text not null check ("window" in ('15m', '1h', '24h', '7d')),
  start_price     double precision not null check (start_price > 0),
  end_price       double precision not null check (end_price > 0),
  pct_move        double precision not null,
  benchmark       text not null,
  benchmark_pct   double precision not null,
  data_source     text not null check (data_source = 'coins' or data_source like 'onchain:%'),
  primary key (signal_id, target, "window")
);

create table coingecko_cache (
  cache_key  text primary key,
  payload    jsonb not null,
  fetched_at timestamptz not null default now()
);
