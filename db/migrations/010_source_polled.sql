-- When each source was last fetched and why the last fetch failed (null when it succeeded), for the status page.
alter table sources add column polled_at timestamptz;
alter table sources add column poll_error text;
