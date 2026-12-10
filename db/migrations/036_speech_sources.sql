-- Speech per source, switched by an operator: a stream source ON is transcribed live by the GPU box, a YouTube channel ON
-- has its uploads transcribed by the box instead of fetched as captions. Streams were all transcribed before, so they start ON.
alter table sources add column speech boolean not null default false;
update sources set speech = true where kind = 'stream';

-- A video session is one upload transcribed from start to end; its episode is built only once the upload is fetched.
alter table stream_sessions add column kind text not null default 'live' check (kind in ('live', 'video'));
update stream_sessions s set kind = 'video' from videos v where v.session_id = s.id;
