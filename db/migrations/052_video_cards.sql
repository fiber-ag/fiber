-- A video run's cards: a title slide or speaker card the video itself showed (photo, name, role), often before anyone
-- talks. The box reads them as it reads the thumbnail and names a voice from them (method 'thumbnail', as the card is
-- the publisher's print either way). Fiber keeps each picture and its people, so a speaker named from a card takes its
-- photo and crop from the picture that printed it.
create table video_cards (
  session_id uuid not null references stream_sessions,
  -- Seconds into the video the card showed.
  t          double precision not null,
  image      bytea not null,
  -- [{name, role, handle, moderator, photo, card}]: photo and card are boxes {x0, y0, x1, y1}, fractions of the picture.
  people     jsonb not null,
  created_at timestamptz not null default now(),
  primary key (session_id, t)
);
