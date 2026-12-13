-- A video's thumbnail names its speakers: the box reads the cards on it (photo, name, role) and names a voice from them
-- (method 'thumbnail'). Fiber keeps the picture and the people it prints, and copies a card onto the person it is linked to.
alter table stream_speakers drop constraint stream_speakers_method_check;
alter table stream_speakers add constraint stream_speakers_method_check
  check (method in ('transcript', 'caption', 'voiceprint', 'agent+voiceprint', 'description', 'thumbnail', 'human'));

create table video_thumbnails (
  session_id uuid primary key references stream_sessions,
  image      bytea not null,
  -- [{name, role, handle, moderator, photo, card}]: photo and card are boxes {x0, y0, x1, y1}, fractions of the picture.
  people     jsonb not null,
  created_at timestamptz not null default now()
);

-- A role read off a caption or a thumbnail card, shown on the person until enrichment finds a reference profile.
alter table entity_profiles drop constraint entity_profiles_source_check;
alter table entity_profiles add constraint entity_profiles_source_check check (source in ('wikipedia', 'coingecko', 'stream', 'manual', 'card', 'none'));

-- When the speaker's card (role, photo, crop) was last copied onto its person; behind updated_at, it is copied again.
alter table stream_speakers add column carded_at timestamptz;
