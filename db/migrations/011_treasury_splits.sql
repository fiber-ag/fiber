-- Cached CoinGecko data for the SOL treasury page; pages read these, never the API.
create table pool_candles (
  network    text not null,
  pool       text not null,
  day        date not null,             -- UTC day; close is the price at the end of it
  open       double precision not null,
  high       double precision not null,
  low        double precision not null,
  close      double precision not null,
  volume_usd double precision not null,
  fetched_at timestamptz not null default now(),
  primary key (network, pool, day)
);

-- One reported balance per issuer, coin and balance date (/public_treasury/{id}/transaction_history).
create table treasury_balances (
  treasury_id  text not null,
  coin_id      text not null,
  entity_id    text references entities,
  balance_date date not null,           -- the "as of" date of the balance; the API gives no disclosure date
  balance      double precision not null,
  net_change   double precision not null,
  source_url   text not null,
  fetched_at   timestamptz not null default now(),
  primary key (treasury_id, coin_id, balance_date)
);

-- Value change between consecutive reported balances, computed in src/treasury.ts.
-- Price fields are null when the pool has no close within 3 days before a balance date.
create table treasury_splits (
  treasury_id      text not null,
  coin_id          text not null,
  pool             text not null,
  start_date       date not null,
  end_date         date not null,
  start_units      double precision not null,
  end_units        double precision not null,
  start_price      double precision,
  end_price        double precision,
  start_price_day  date,
  end_price_day    date,
  units_effect_usd double precision,    -- (end_units - start_units) * end_price
  price_effect_usd double precision,    -- start_units * (end_price - start_price)
  total_usd        double precision,    -- sum of the two = end value - start value
  end_source_url   text not null,
  primary key (treasury_id, coin_id, start_date)
);
