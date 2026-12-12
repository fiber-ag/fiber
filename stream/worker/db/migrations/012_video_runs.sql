-- A session is a live stream followed as it happens, or one recorded video run from its first second to its last.
-- A video run keeps what YouTube says about the video (its speakers are named with it), whether its whole-file
-- speaker pass landed (only then is it a transcript), and, when it ended without one, what kind of end that was:
-- it broke ('failed'), YouTube refused the lookup ('blocked'), or the box was told to stop it ('stopped').
alter table sessions
  add column kind       text not null default 'live' check (kind in ('live', 'video')),
  add column media      jsonb,
  add column complete   boolean not null default false,
  add column error_kind text check (error_kind in ('failed', 'blocked', 'stopped'));
