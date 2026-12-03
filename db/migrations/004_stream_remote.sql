alter table stream_sessions add column remote_id text unique;
alter table stream_sessions add column last_seq bigint not null default 0;

alter table stream_segments add column speaker text;
alter table stream_segments add column seq bigint;
alter table stream_segments add constraint stream_segments_session_seq unique (session_id, seq);
