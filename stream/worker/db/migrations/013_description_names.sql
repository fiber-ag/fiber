-- A recording's speaker named from what its publisher wrote: a chapter line of the description, or the title of a
-- talk with one voice. The name is spelt by the publisher, as a caption's is, but it is tied to the voice by code
-- reading the talk times, not by a picture, so it ranks with a transcript name.
alter table speakers drop constraint speakers_name_source_check;
alter table speakers add constraint speakers_name_source_check check (name_source in ('transcript', 'caption', 'voiceprint', 'description'));
