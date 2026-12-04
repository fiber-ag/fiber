-- The article's own picture (og:image or twitter:image) for the news front page, and when it was looked for,
-- so items without one are not fetched again.
alter table items add column image_url text;
alter table items add column image_checked_at timestamptz;
