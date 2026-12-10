# Entity Photos in Postgres Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store every entity photo (agent avatars and hand-pinned photos) as bytes in Postgres, serve them from there, and let the avatar pass drain its whole queue.

**Architecture:** A content-addressed `photos` table keyed by today's file name. `savePhoto` inserts into it through the caller's db/transaction client and returns `/api/profile-images/<name>`. The existing route reads from the table instead of disk. A one-shot, idempotent `fiber photos import` moves existing files in, and `deploy.sh` runs it during the cutover deploy so no picture goes missing.

**Tech Stack:** TypeScript on Node (`node --test`), `pg`, Next.js route handler, plain SQL migrations in `db/migrations/`.

**Spec:** `docs/superpowers/specs/2026-12-10-photos-in-postgres-design.md`

## Global Constraints

- Photo URL shape: `/api/profile-images/<name>`, with `<name>` matching `^[a-z0-9-]+-[a-f0-9]{8}\.(jpg|png|webp|gif)$` (today's `photoName` output, unchanged).
- Inserts are `on conflict (name) do nothing`: writing the same photo twice is a no-op.
- Route keeps `Content-Type` from the row, `X-Content-Type-Options: nosniff`, `Cache-Control: public, max-age=31536000, immutable`; 400 for a bad name, 404 for an unknown one.
- Nothing writes image files at runtime once this lands. `PHOTO_DIR`, `AvatarDeps.photoDir`, and the `dir`/`urlPrefix` parameters are deleted, not deprecated.
- The avatar scheduler entry is `['fiber', 'avatars']`, with no `--limit`.
- Stage named files only (`git add <path>`); never `git add -A`. Profile files swept into a commit once broke a prod deploy.

## Review Focus

1. **Cutover gap:** between the deploy's migration and the restart, the old process still serves files; after the restart the new route reads the DB. Every photo that was a file must be in `photos` before the restart → Task 3 puts the import in `deploy.sh` after `migrate`, and again after the restart for files written during the build.
2. **Pinned URL rewrite:** an `entity_profiles.image_url` or `entities.meta->>'image'` that still says `/profiles/<name>` must point at `/api/profile-images/<name>` after import, or the web shows initials → Task 3 test.
3. **Pin undo:** `fiber undo` on a `set_profile` revision restores the old `image_url`; the photo row stays (content-addressed, harmless) → Task 1 keeps the existing undo assertion green.
4. **Dry run writes nothing:** `findAvatar(..., { dryRun: true })` must leave `photos` empty → Task 1 test.
5. **No limit means all:** `pendingAvatars(db, {})` returns every pending entity, not 20; `--limit 0`/negatives still throw → Task 2 test.

---

### Task 1: `photos` table and DB-backed `savePhoto`

**Files:**
- Create: `db/migrations/037_photos.sql`
- Modify: `src/profile.ts` (`PHOTO_DIR` at :9-10, `setProfile` at :44-53, `savePhoto` at :243-249)
- Modify: `src/avatar.ts` (`AvatarDeps` at :21, `choose` commit at :294)
- Test: `test/profile.test.ts`, `test/avatar.test.ts`

**Interfaces:**
- Produces: table `photos (name text primary key, mime text not null, bytes bytea not null, created_at timestamptz not null default now())`.
- Produces: `savePhoto(db: Pick<pg.ClientBase, 'query'> | Db, entityId: string, image: ImageBytes): Promise<string>` in `src/profile.ts`, returning `/api/profile-images/<photoName(...)>`.
- Produces: `setProfile(db: Db, entityId: string, pin: ProfilePin, a: Actor)` (no `dir`).

- [ ] **Step 1: Update the tests to assert rows, not files**
  - `test/profile.test.ts` savePhoto case: drop the tmp dir; call `savePhoto(db, 'Person:TEST', result.image)` inside `withSchema('photo', ...)`; assert the URL matches `/^\/api\/profile-images\/person-test-[a-f0-9]{8}\.png$/`, a second call returns the same URL, and `select count(*)::int as n, min(mime) as mime from photos` is `{ n: 1, mime: 'image/png' }`.
  - `test/profile.test.ts` pinned-profile case: drop `out`/`readdir`; assert `r.profile.image_url` matches `/^\/api\/profile-images\/p-matt-[0-9a-f]{8}\.png$/` and `select bytes from photos where name = <name>` equals `PNG` (`Buffer.compare(...) === 0`).
  - `test/avatar.test.ts`: remove every `photoDir: dir` and the tmp dirs; where it asserted `readdir(dir).length === 1`, assert `select count(*)::int as n from photos` is `1`; in the dry-run case assert it is `0`.

- [ ] **Step 2: Run them and watch them fail**
  Run: `pnpm test` → FAIL (`relation "photos" does not exist` / savePhoto signature).

- [ ] **Step 3: Implement**
  - `037_photos.sql` creates the table above.
  - `savePhoto` runs `insert into photos (name, mime, bytes) values ($1, $2, $3) on conflict (name) do nothing` and returns the URL. Delete `PHOTO_DIR`, the `mkdir`/`writeFile` imports if unused, and the doc comment that says photos are committed.
  - `setProfile` calls `savePhoto(tx, ...)` inside its existing `transaction`, so the photo and the profile commit together (move the call into the transaction; the `loadPhoto`/`sniffImage` checks stay before it).
  - `choose` calls `savePhoto(tx, s.dossier.id, v.image)`. Delete `photoDir` from `AvatarDeps`.
  - Update `setProfile`'s doc comment: "the photo is downloaded once and stored in the database".

- [ ] **Step 4: Run tests**
  Run: `pnpm test` → PASS. Also `pnpm exec tsc --noEmit -p .` (or the repo's typecheck) → no errors.

- [ ] **Step 5: Commit**
  ```bash
  git add db/migrations/037_photos.sql src/profile.ts src/avatar.ts test/profile.test.ts test/avatar.test.ts
  git commit -m "feat(photos): store entity photos in Postgres instead of web/public/profiles"
  ```

### Task 2: Uncap the avatar pass

**Files:**
- Modify: `src/avatar.ts` (`pendingAvatars`, `limit` default)
- Modify: `src/cli.ts:440-448` (`avatars` case)
- Modify: `scripts/start.ts:23`
- Test: `test/avatar.test.ts`

**Interfaces:**
- Produces: `pendingAvatars(db, opts)` with `opts.limit` optional; `undefined` → no SQL limit (`limit $3` with `null` means all in Postgres).

- [ ] **Step 1: Failing test** `pendingAvatars returns every pending entity when no limit is given`: insert 25 `person` entities, assert `(await pendingAvatars(db)).length === 25`; assert `pendingAvatars(db, { limit: 0 })` rejects `/positive integer/`.
- [ ] **Step 2: Run** `pnpm test` → FAIL (returns 20).
- [ ] **Step 3: Implement** validate `limit` only when given; pass `opts.limit ?? null`. CLI passes `limit: flag(args, '--limit') ? Number(...) : undefined`. `start.ts`: `avatars: ['fiber', 'avatars']`.
- [ ] **Step 4: Run** `pnpm test` → PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add src/avatar.ts src/cli.ts scripts/start.ts test/avatar.test.ts
  git commit -m "chore(avatars): drain the whole avatar queue each pass"
  ```

### Task 3: Serve from the DB, import existing files, cut over in deploy

**Files:**
- Modify: `web/app/api/profile-images/[file]/route.ts`
- Modify: `src/profile.ts` (add `importPhotos`), `src/cli.ts` (add `photos import` case and usage text)
- Modify: `ops/omarchy/deploy.sh`
- Test: `test/profile.test.ts`

**Interfaces:**
- Consumes: `photos` table and `photoName` from Task 1.
- Produces: `importPhotos(db: Db, dir: URL): Promise<{ imported: number; rewritten: number }>` in `src/profile.ts`; CLI `fiber photos import [DIR]` (default `web/public/profiles/` relative to the repo root; a missing dir imports 0 and exits 0).

- [ ] **Step 1: Failing test** `importPhotos moves files into photos and repoints /profiles URLs`: write two valid images into a tmp dir under names matching the filename regex, plus `notes.txt` (skipped). Insert entity `p:a` with `entity_profiles.image_url = '/profiles/<name1>'` and entity `p:b` with `meta = {"image":"/profiles/<name2>"}`. Run `importPhotos` twice. Assert the second run returns `{ imported: 0, rewritten: 0 }`, `photos` has 2 rows with the right mimes, `p:a`'s image_url is `/api/profile-images/<name1>`, and `p:b`'s `meta->>'image'` is `/api/profile-images/<name2>`.
- [ ] **Step 2: Run** `pnpm test` → FAIL (`importPhotos` not exported).
- [ ] **Step 3: Implement**
  - `importPhotos`: read the dir (ENOENT → zero counts), keep names matching the filename regex, `sniffImage` the bytes (skip non-images), insert `on conflict do nothing` (count `rowCount`), then two `update`s that `replace(..., '/profiles/', '/api/profile-images/')` where the value starts with `/profiles/`; return counts.
  - Route: query `select mime, bytes from photos where name = $1` through `pool` from `web/lib/db.ts`; 404 if no row; same headers as today, `Content-Type` from `mime`. Remove the `fs` imports.
  - `deploy.sh`: after `pnpm fiber migrate`, add `pnpm fiber photos import`; after `systemctl --user restart fiber.service`, add it again (catches files an old avatar process wrote during the build). Comment: one-shot for the photos cutover, removed in Task 4.
- [ ] **Step 4: Run** `pnpm test` → PASS; `pnpm --dir web build` → succeeds.
- [ ] **Step 5: Verify locally on the real route:** `pnpm fiber migrate && pnpm fiber photos import`, start the web app, `curl -sI localhost:3000/api/profile-images/<a name from web/public/profiles>` → `200`, `content-type: image/...`; a made-up `x-deadbeef.png` → `404`.
- [ ] **Step 6: Commit**
  ```bash
  git add web/app/api/profile-images/[file]/route.ts src/profile.ts src/cli.ts ops/omarchy/deploy.sh test/profile.test.ts
  git commit -m "feat(photos): serve photos from Postgres and import the existing files on deploy"
  ```

### Task 4: Deploy, verify on prod, then remove the files

Ops task. Needs the user's go-ahead to push to `main`, which deploys.

- [ ] **Step 1:** Push Tasks 1-3. Watch the deploy log for two `photos import` lines (the first should report ~168 imported on prod).
- [ ] **Step 2: Verify on prod** (`ssh fiber-aws`): every `found` avatar resolves. For each `image_url` in `select image_url from entity_avatars where status = 'found' union select image_url from entity_images where image_url like '/api/profile-images/%'`, `curl -s -o /dev/null -w '%{http_code}' https://fiber.ag<url>` → all `200`. `select count(*) from entity_avatars a where status='found' and not exists (select 1 from photos p where '/api/profile-images/' || p.name = a.image_url)` → `0`.
- [ ] **Step 3: Remove files from the repo:** `git rm -r --cached web/public/profiles` then delete the local dir, add `web/public/profiles/` to `.gitignore`, remove the two `photos import` lines from `deploy.sh`. Keep `importPhotos` and the CLI command (it is how a local DB gets the files back from an old checkout).
  ```bash
  git add .gitignore ops/omarchy/deploy.sh web/public/profiles
  git commit -m "chore(photos): drop web/public/profiles now that photos live in Postgres"
  ```
- [ ] **Step 4:** Push; after it deploys, on prod `rm -rf ~/fiber/web/public/profiles` and confirm `git status --short` is clean.
- [ ] **Step 5:** Confirm the uncapped pass ran: after the next hourly avatar run, `select count(*) from entities e left join entity_avatars a on a.entity_id = e.id left join entity_profiles p on p.entity_id = e.id where e.type in ('person','org') and (p.source is null or p.source <> 'manual') and a.entity_id is null` → `0` (pinned entities never get a row).

## Out of scope, found while planning

- At least 4 entities (Anap, LQWD, Canton Strategic Holdings, SPK) gave up because `search_wikidata`/`lookup_company` "returned 'No such tool available'". The prompt names the right tools, so this is not a stale prompt (correcting the design's guess): the model seems to have called the CLI's native tool channel instead of answering with a JSON action. The cause is unknown; debug it separately, then re-run those ids with `fiber avatars <ids> --force`.
