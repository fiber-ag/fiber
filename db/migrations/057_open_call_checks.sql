-- An open call is a price forecast with a bar and no date ("Solana will reach $500"). It never comes due, so the verdict
-- pass looks at it once a day until the price touches the bar; this notes the last look.
create table if not exists open_call_checks (
  claim_id   bigint primary key references claims on delete cascade,
  checked_at timestamptz not null default now()
);
