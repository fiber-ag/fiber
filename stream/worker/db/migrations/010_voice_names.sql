-- A voice the box recognised from the voiceprints Fiber keeps of people it has named before.
alter table speakers drop constraint speakers_name_source_check;
alter table speakers add constraint speakers_name_source_check check (name_source in ('transcript', 'caption', 'voiceprint'));
