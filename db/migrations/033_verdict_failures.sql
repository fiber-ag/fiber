-- A verdict attempt that failed without an llm_calls row (the price path: CoinGecko or its payload). With failed
-- verdict llm_calls they cap how often a claim is tried.
create table verdict_failures (
  id        bigserial primary key,
  claim_id  bigint not null references claims on delete cascade,
  method    text not null check (method in ('price', 'agent')),
  error     text not null,
  failed_at timestamptz not null default now()
);

create index verdict_failures_claim on verdict_failures (claim_id);
