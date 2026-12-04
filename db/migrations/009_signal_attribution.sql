-- From prompt v6: primary when the speaker (or the announcing subject) says it in their own voice, reported when
-- someone relays another party's claim. Signals extracted before v6 stay null.
alter table signals add column attribution text check (attribution in ('primary', 'reported'));
