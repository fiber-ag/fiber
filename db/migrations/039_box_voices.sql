-- The box names voices; Fiber links those names to people and remembers each person's voice. Fiber's own transcript
-- namer is gone, and with it its cursor and the weak voiceprint candidates it was asked about.
alter table stream_sessions drop column named_seq;
alter table session_voices
  drop column candidates,
  drop column asked_call_id;
