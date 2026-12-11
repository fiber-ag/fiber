-- A voice the box finds to be reading promos or idents. While it is, the voice is linked to no person, matched to
-- nobody and stores no voiceprint; the box lifts the flag if the voice goes on to speak live.
alter table stream_speakers add column promo boolean not null default false;
