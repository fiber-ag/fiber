-- Video runs: a YouTube link an operator adds is a row of videos the stream box transcribes in a free slot.
-- origin tells a link from an upload a channel listing found; images asks the box to read the picture for name captions.
alter table videos
  add column origin       text not null default 'listed' check (origin in ('listed', 'link')),
  add column images       boolean not null default false,
  add column requested_at timestamptz,
  add column description  text,
  add column channel      text;

alter table videos drop constraint videos_status_check;
alter table videos add constraint videos_status_check
  check (status in ('pending', 'fetched', 'no_captions', 'blocked', 'error', 'cancelled'));

-- Every link is filed under one source of its own kind; nothing polls it.
alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check check (kind in ('rss', 'stream', 'coingecko', 'treasury', 'telegram', 'x', 'video'));
insert into sources (id, kind, url, tier, speech) values ('youtube-links', 'video', 'https://www.youtube.com', 2, false)
  on conflict (id) do nothing;

-- A name the box took from a video's description (a chapter line, or the one person a talk's title names).
alter table stream_speakers drop constraint stream_speakers_method_check;
alter table stream_speakers add constraint stream_speakers_method_check
  check (method in ('transcript', 'caption', 'voiceprint', 'agent+voiceprint', 'description', 'human'));
