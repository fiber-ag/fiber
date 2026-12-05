-- Working memory. A lesson is a correction to one agent's output, from the review agent or a person, scoped to where
-- it applies. Active lessons go into that agent's context; a person retires or promotes them (into a prompt version or
-- a code rule). Lessons never change a prompt by themselves.
create table memories (
  id             bigserial primary key,
  agent_id       text not null,
  scope_kind     text not null check (scope_kind in ('global', 'source', 'entity', 'episode')),
  scope_id       text,
  body           text not null,
  example        jsonb,
  origin         text not null check (origin in ('review', 'human')),
  origin_call_id bigint references llm_calls,
  status         text not null default 'active' check (status in ('active', 'retired', 'promoted')),
  reason         text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  check ((scope_kind = 'global') = (scope_id is null))
);
-- One mined lesson per claim of a reviewed call, whichever review prompt version found it.
create unique index memories_mined on memories ((example->>'call_id'), (example->>'key')) where origin = 'review';
create index memories_active on memories (agent_id, scope_kind, scope_id) where status = 'active';

-- What went into a call besides its prompt: lesson, claim and speaker ids from context assembly.
alter table llm_calls add column context jsonb;
-- Lesson ids an eval run had in context; null when context was off.
alter table eval_runs add column lessons bigint[];
