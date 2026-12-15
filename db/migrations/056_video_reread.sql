-- A new video prompt version no longer reads every video again on its own: that spent a burst of calls the moment a
-- version shipped. A video is read again only when asked (fiber videos reread), which notes here the version asked for.
alter table videos add column if not exists reread_version text;
