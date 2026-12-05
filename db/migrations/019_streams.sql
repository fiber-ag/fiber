-- Phase 2: stream sessions become episodes whose spans are speaker turns.
-- A segment belongs to the span built from it; null means not yet spanned.
alter table stream_segments add column span_id bigint references spans on delete set null;
create index stream_segments_unspanned on stream_segments (session_id, t0) where span_id is null;

-- Which call set a span's noise label, and how its speaker was identified.
alter table spans
  add column noise_call_id     bigint references llm_calls,
  add column person_confidence real check (person_confidence between 0 and 1),
  add column person_evidence   text,
  add column person_call_id    bigint references llm_calls;
create index spans_unlabeled on spans (episode_id, ord) where noise is null;

create unique index episodes_stream_session on episodes (stream_session_id) where kind = 'stream';
create index episode_items_episode on episode_items (episode_id);
