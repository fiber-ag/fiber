-- The video judge before review v5 was not shown the speaker label on each turn and was told there was none, so it
-- failed correctly attributed claims as "naming X as the speaker is unsupported". Each such failure became a lesson that
-- is shown to the video arguments agent whenever its entity is a candidate, telling it to drop speakers it should keep.
-- Lessons from that judge are retired (not deleted); v5 reviews mine new ones.
update memories m set status = 'retired', reason = 'mined from a video review that could not see speaker labels (before review v5)', updated_at = now()
where m.status = 'active' and m.origin = 'review' and m.agent_id = 'arguments-video'
  and exists (select 1 from llm_calls r where r.id = m.origin_call_id and r.step = 'review' and r.prompt_version in ('v1', 'v2', 'v3', 'v4'));
