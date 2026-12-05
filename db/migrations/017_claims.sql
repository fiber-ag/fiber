-- Topics ("AI trade", "inflation") are entities a claim can be about, alongside assets, people and orgs.
alter table entities drop constraint entities_type_check;
alter table entities add constraint entities_type_check check (type in ('asset', 'person', 'org', 'topic'));

-- One row per claim a desk agent found. Source, link and publish time come from the item; nothing here repeats them.
create table claims (
  id                 bigserial primary key,
  item_id            text not null references items,
  call_id            bigint not null references llm_calls,
  desk               text not null,
  speaker_entity_id  text references entities,
  speaker_name       text,
  speaker_role       text,
  attribution        text not null check (attribution in ('primary', 'reported')),
  entity_id          text not null references entities,
  target             text,
  claim              text not null,
  quote              text not null,
  -- Seconds into the source video where the quote's turn starts; null for text sources.
  quote_at_s         int,
  said_at            timestamptz not null,
  stance             text not null check (stance in ('bullish', 'bearish', 'neutral')),
  certainty          text not null check (certainty in ('certain', 'likely', 'possible')),
  condition          text,
  prediction         jsonb check (prediction is null or prediction->>'type' in ('price', 'event')),
  target_time        date,
  metadata           jsonb not null default '{}',
  created_at         timestamptz not null default now()
);

create index claims_entity on claims (entity_id, said_at desc);
create index claims_speaker on claims (speaker_entity_id, said_at desc);
create index claims_due on claims (target_time) where prediction is not null;

-- Written only by the resolver, never by a desk, so the two never contend for a claim row. Latest row wins.
create table claim_resolutions (
  id          bigserial primary key,
  claim_id    bigint not null references claims on delete cascade,
  verdict     text not null check (verdict in ('true', 'false', 'partial', 'unresolvable')),
  evidence    jsonb not null,
  call_id     bigint references llm_calls,
  resolved_at timestamptz not null default now()
);

create index claim_resolutions_claim on claim_resolutions (claim_id, resolved_at desc);
