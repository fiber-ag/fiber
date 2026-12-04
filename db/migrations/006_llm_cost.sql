-- An item whose title repeats a story already sent to extraction within 48 h is not extracted again.
alter table items add column story_of text references items;

-- 'gate': a cheap model screens each item before extraction. 'always': every triaged-in item is extracted.
alter table sources add column extract text not null default 'always' check (extract in ('always', 'gate'));
