-- The article's paragraphs, read from the same page fetch that finds its picture, so a claim page can show the
-- passage a quote came from. Pages already fetched for pictures alone are fetched once more for their text.
alter table items add column article_text text;
update items set image_checked_at = null where image_checked_at is not null and article_text is null;
