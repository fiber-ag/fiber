-- A video comes in one way only: an operator adds its link and the stream box transcribes it. The channel listing and
-- the YouTube captions fetch are gone, so what they left behind is tidied up.

-- Uploads that were listed and never read hold nothing: no transcript, no claims.
delete from videos where origin = 'listed' and session_id is null;

-- Uploads that were read keep their transcript and claims, and are videos like any other from here on.
update videos set origin = 'link', requested_at = coalesce(requested_at, listed_at) where origin = 'listed';
alter table videos alter column origin set default 'link';

-- A YouTube channel is no longer something speech can be switched on for; only live streams are.
update sources set speech = false where kind <> 'stream' and speech;
