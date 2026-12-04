-- The macro tags a proxy move stands for ("rates, usd"); null when the claim names the target itself.
alter table signal_moves add column via text;

-- fiber moves rebuilds each recent stream claim's timed segments and finds the next item in its session.
create index if not exists stream_segments_windowed on stream_segments (session_id, t0) where windowed;
create index if not exists items_stream_session_published on items (stream_session_id, published_at) where stream_session_id is not null;
