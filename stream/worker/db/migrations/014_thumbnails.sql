-- A recording's thumbnail, read once at the end of a video run. Conference uploads print each speaker's photo, name and
-- role on it, spelt by the publisher. A name the thumbnail confirms is tied to a voice by the transcript or by code
-- (the moderator, or the last voice left), so it ranks with a transcript name, as a description name does.
alter table speakers drop constraint speakers_name_source_check;
alter table speakers add constraint speakers_name_source_check check (name_source in ('transcript', 'caption', 'voiceprint', 'description', 'thumbnail'));

create table thumbnails (
  session_id uuid primary key references sessions (id),
  -- Null when YouTube had no thumbnail for the video.
  image      bytea,
  -- [{name, role, handle, moderator, photo, card}]: the people the thumbnail names, boxes as fractions of the picture.
  people     jsonb not null default '[]'::jsonb,
  call_id    bigint references llm_calls (id),
  created_at timestamptz not null default now()
);
