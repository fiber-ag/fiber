-- Cards in a recording: a title slide or speaker card (photo, name, role) the video shows, often before anyone talks,
-- which the caption band and its speech test cannot use. The box sends every whole picture whose text changed
-- (card.frame); the picture is kept only when its text reads like a person's name. A frame that is not kept still
-- marks when the card before it stopped showing. The final naming pass reads a few of the kept ones, like a thumbnail.
create table card_frames (
  id         bigserial primary key,
  session_id uuid not null references sessions (id),
  t          double precision not null,
  ocr_text   text not null,
  frame      bytea,
  -- [{name, role, handle, moderator, photo, card}] as the vision call read them; null until read.
  people     jsonb,
  call_id    bigint references llm_calls (id),
  created_at timestamptz not null default now()
);
create index card_frames_session_t on card_frames (session_id, t);
