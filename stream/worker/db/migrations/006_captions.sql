-- Phase 6: speaker names from on-screen captions. Additive only; the previous image never reads these columns or tables.

-- Every caption crop the speech service sent, with its local OCR text. The image is served to the drawer.
create table caption_frames (
  id         bigserial primary key,
  session_id uuid not null references sessions (id),
  t          double precision not null,
  ocr_text   text not null,
  image      bytea not null,
  created_at timestamptz not null default now()
);
create index caption_frames_session_t on caption_frames (session_id, t);

-- What the vision model read in a crop. call_id is null when no call was made (empty OCR text).
create table caption_readings (
  id         bigserial primary key,
  session_id uuid not null references sessions (id),
  frame_id   bigint not null references caption_frames (id),
  call_id    bigint references llm_calls (id),
  kind       text not null check (kind in ('person', 'headline', 'promo', 'other', 'none')),
  name       text,
  title      text,
  text       text,
  created_at timestamptz not null default now()
);
create index caption_readings_frame on caption_readings (frame_id);

-- Every judged caption span, accepted or not: the audit trail of a caption name. shares holds speech seconds per
-- speaker id inside the span, merges resolved; speaker_id is the dominant one, null when none.
create table caption_spans (
  id             bigserial primary key,
  session_id     uuid not null references sessions (id),
  name           text not null,
  title          text,
  text           text not null,
  t0             double precision not null,
  t1             double precision not null,
  first_frame_id bigint not null references caption_frames (id),
  shares         jsonb not null,
  speaker_id     text,
  status         text not null check (status in ('accepted', 'rejected')),
  reason         text,
  created_at     timestamptz not null default now()
);
create index caption_spans_session_t0 on caption_spans (session_id, t0);

-- Where the current name came from. Null while unnamed; a caption name outranks a transcript one.
alter table speakers
  add column name_source   text check (name_source in ('transcript', 'caption')),
  add column name_frame_id bigint references caption_frames (id);

update speakers set name_source = 'transcript' where name is not null;
