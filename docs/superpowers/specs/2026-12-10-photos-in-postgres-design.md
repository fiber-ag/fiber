# Entity photos in Postgres

Date: 2026-12-10. Size: small change.

## Intent

Entity photos (agent-found avatars and hand-pinned photos) are written as files into `web/public/profiles/` inside the
repo checkout. On prod that leaves 111 untracked files in the working tree, and an earlier commit that swept them in
broke a deploy. Photos are data, not code: they belong in the database, next to the rows that reference them.

Separately, 225 of 586 people and orgs have never been tried by the avatar agent, because the scheduler runs
`avatars --limit 10` once an hour. At ~$0.0025 per entity (361 entities cost $0.91), draining the whole backlog costs
about $0.56, so the cap goes.

## Goals

- Every photo's bytes live in Postgres; nothing writes image files at runtime.
- Avatars and pinned photos share one store and one URL shape.
- The avatar pass drains its whole queue each run.

## Non-goals

- Raising the found rate for the 219 entities the agent gave up on (separate work).
- Hotlinking origin URLs or S3 (considered and rejected below).

## Anti-goals

- Any photo that renders today goes blank after the change.
- A deploy or `git status` on prod ever again depends on image files.

## Approaches

1. **Bytes in Postgres (chosen).** One `photos` table, served by the existing `/api/profile-images/<name>` route.
   No new infra, $0, backups cover it, keeps the verify-once-then-freeze property of downloading. ~20 MB of rows.
2. Link to `origin_url` directly. Least code, but unavatar rate limits, rotating `og:image`s and hotlink blocking
   silently degrade to initials and need a re-check job.
3. S3. Also robust and cheap (cents a month), but adds a bucket, IAM credentials on the box, and a failure point for
   what Postgres already does here.

## Design

- **Migration `037_photos.sql`**: `photos (name text primary key, mime text not null, bytes bytea not null,
  created_at timestamptz not null default now())`. `name` is today's `photoName` (`p-slug-<hash8>.<ext>`), content
  addressed, so inserts are `on conflict do nothing` (idempotent, same as the current `wx` write).
- **`savePhoto`** inserts into `photos` (taking the db or transaction client) and always returns
  `/api/profile-images/<name>`. The `dir`/`urlPrefix` parameters and `PHOTO_DIR` go.
  - Avatar `choose` writes the photo in the same transaction as its `entity_avatars` row.
  - `setProfile` (pins) writes via the same function; pinned `image_url`s become `/api/profile-images/...`.
- **Route** `web/app/api/profile-images/[file]/route.ts` reads `bytes, mime` from `photos` by name (same filename
  regex, same immutable cache headers, 404 when absent) instead of the filesystem.
- **Backfill**: a one-off `fiber photos import` (or script) reads every file in `web/public/profiles/` and inserts it.
  Run on prod before deploying the reading route, then locally. Rewrite any `entity_profiles.image_url` /
  `meta.image` still pointing at `/profiles/...` to `/api/profile-images/...` (prod has none today; local may).
- **Remove** `web/public/profiles/` from the repo and add it to `.gitignore`; delete the prod copies after the backfill
  is verified (every `found` avatar's URL returns 200).
- **Scheduler**: `avatars: ['fiber', 'avatars']` in `scripts/start.ts`, matching 073039a for the other queues.
  `pendingAvatars`' default `limit` of 20 must become "no limit" when the CLI gives none.

## Left to the builder

- Exact name of the import command; whether the avatar prompt's stale tool reference ("No such tool available" seen
  once) is fixed in the same pass (cheap, recommended).
- Test updates in `test/avatar.test.ts` / `test/profile.test.ts` to assert rows in `photos` instead of files.
