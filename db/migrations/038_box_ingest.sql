-- The stream box pushes sessions, speakers and turns into Fiber (web/lib/box.ts). Additive only.
alter table stream_sessions add column ended_at timestamptz;

-- The box names speakers later than it hears them, so a row may exist unnamed; captions are a second naming method.
alter table stream_speakers
  add column merged_into text,
  alter column name drop not null,
  alter column evidence drop not null;
alter table stream_speakers drop constraint stream_speakers_method_check;
alter table stream_speakers add constraint stream_speakers_method_check
  check (method in ('transcript', 'caption', 'voiceprint', 'agent+voiceprint', 'human'));

-- Which stream sources the box may run, and in what order; null priority falls back to the source's tier.
alter table sources
  add column stream_enabled boolean not null default true,
  add column stream_priority int;
update sources set stream_priority = tier where kind = 'stream';

create table box_status (
  box_id      text primary key,
  at          timestamptz not null,
  payload     jsonb not null,
  received_at timestamptz not null default now()
);

create table box_settings (
  box_id text primary key,
  slots  int not null default 2 check (slots >= 0)
);
-- Five live streams at once ran on the Monash box within real time (measured 2026-12-10; six left no headroom).
insert into box_settings (box_id, slots) values ('monash', 5);
