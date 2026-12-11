-- What the streams page needs to check a name. The box says how sure it is of the name (confidence); Fiber says how
-- sure it is of the person the name was linked to (link_confidence). Until now the link overwrote the name's confidence.
alter table stream_speakers add column link_confidence real;
update stream_speakers set link_confidence = confidence where entity_id is not null and method in ('transcript', 'caption');

-- The on-screen caption that named a speaker: the crop the box read the name, role and organisation from. One per speaker.
create table speaker_captions (
  session_id uuid not null references stream_sessions,
  label      text not null,
  frame_id   bigint not null,
  image      bytea not null,
  created_at timestamptz not null default now(),
  primary key (session_id, label)
);
