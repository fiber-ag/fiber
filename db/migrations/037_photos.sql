-- Entity photo bytes, content addressed by the name in their /api/profile-images/<name> URL.
create table photos (
  name text primary key check (name ~ '^[a-z0-9-]+-[a-f0-9]{8}\.(jpg|png|webp|gif)$'),
  mime text not null,
  bytes bytea not null,
  created_at timestamptz not null default now()
);
