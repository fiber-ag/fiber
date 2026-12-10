-- Stream box: where a session came from, its queue priority, and the outbox of settled turns. Additive only.

alter table sessions
  add column source_id text,
  add column priority  integer;

-- A turn is written once, when it has settled; (session_id, seq) never changes after that.
create table outbox_turns (
  session_id uuid not null references sessions (id),
  seq        integer not null,
  t0         double precision not null,
  t1         double precision not null,
  speaker_id text,
  text       text not null,
  -- The position of the last word this turn holds: segments.id and the word's index in that segment (0 for a segment with no words).
  last_segment_id bigint  not null,
  last_word       integer not null,
  created_at timestamptz not null default now(),
  primary key (session_id, seq)
);

-- How far the pusher got for each session, and whether it gave up on it.
create table push_state (
  session_id       uuid primary key references sessions (id),
  sent_seq         integer not null default 0,
  -- Set by the settler's final run: no turn will be appended after this.
  settled_at       timestamptz,
  final_pushed_at  timestamptz,
  set_aside_at     timestamptz,
  set_aside_reason text
);
