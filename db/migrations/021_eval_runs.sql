-- One row per eval run: a stage's prompt version scored on a frozen eval set. Runs compare only on the same set_hash
-- (and judge_version, when a model judged them). Per-example calls live in llm_calls with subject_kind 'eval' or 'call'.
create table eval_runs (
  id             bigserial primary key,
  stage          text not null,
  prompt_version text not null,
  judge_version  text,
  set_hash       text not null,
  n              int not null,
  scores         jsonb not null,
  cost_usd       double precision not null,
  created_at     timestamptz not null default now()
);
create index eval_runs_stage on eval_runs (stage, created_at desc);
