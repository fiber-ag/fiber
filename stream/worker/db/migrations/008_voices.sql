-- A speaker's voiceprint: the registry's centroid for that voice and how many windows it averages. Fiber matches it
-- against the people it already knows, so a voice heard in an earlier session is named without a caption or an introduction.
alter table speakers
  add column voice   real[],
  add column voice_n integer;
