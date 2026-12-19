-- How a lesson has done since it went into context: `shown` counts reviewed calls that had it, `repeated` those whose
-- review still failed the lesson's criteria on a claim in its scope. Recomputed in full by scoreLessons.
alter table memories add column shown int not null default 0, add column repeated int not null default 0;

-- A consolidated lesson replaces several of one entity's lessons; a person applies the model's draft.
alter table memories drop constraint memories_origin_check;
alter table memories add constraint memories_origin_check check (origin in ('review', 'human', 'consolidated'));

-- One sentence embedding per lesson for similar-lesson recall. Same raw float32 format as claim_embeddings.
create table lesson_embeddings (
  memory_id bigint primary key references memories(id) on delete cascade,
  model text not null,
  vec bytea not null
);
