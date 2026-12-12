# Retire article sources

Date: 2026-12-13. Size: small change.

## Why

Article feeds are noisy on both axes. They clutter the feed with low-signal claims and spend LLM calls for nothing.
Prod counts since the 2026-12-10 wipe: CoinGecko news gives 1966 of about 3.2k claims, while `sec-form4` (2688 items)
and `prnewswire` (1138 items) give 0 claims and cause 3,535 LLM calls tied to an item. Focus moves to YouTube videos, X, and
live streams.

## Goals

- Stop polling 15 article sources on prod: `coindesk`, `theblock`, `decrypt`, `cointelegraph`, `helius`,
  `bloomberg-markets`, `bloomberg-economics`, `wsj-markets`, `marketwatch`, `nikkei-asia`, `businesswire`,
  `prnewswire`, `sec-8k`, `sec-form4`, `watcherguru`.
- Keep `coingecko-news`, `coingecko-treasury`, all 7 YouTube `*-yt` feeds, the macro and regulator feeds (`fed-*`,
  `ecb-press`, `boj`, `boe`, `bea`, `bls-*`, `sec-press`, `esma`), all streams, and `x`.
- Future cuts are a `registry/sources.json` edit, nothing more.

## Non-goals

- No deleting items, claims, or other history from cut sources. Past claims stay in the feed.
- No change to the YouTube, X, or stream pipelines.

## Anti-goals

- Cutting the `rss` kind wholesale. The YouTube channels and macro feeds are `rss`.
- Any destructive migration on prod data.

## Approaches

1. **Retire flag (picked).** Add `sources.retired_at`. Seed stamps rows missing from the registry and clears it on rows that come
   back. Readers that poll skip retired rows. Keeps history, and the registry stays the source of truth.
2. **Poll filters by registry ids.** No schema change, but the `sources` table keeps calling dead sources live.
3. **Hard delete.** Loses graded history, needs a long cascade, and can't be undone on prod.

## Design

- Migration `044_source_retired.sql`: `alter table sources add column retired_at timestamptz`.
- `seed` (`src/registry.ts`, inside the existing transaction): after the upsert loop, run
  `update sources set retired_at = case when id = any($1) then null else coalesce(retired_at, now()) end` with the registry ids.
  Idempotent. A returning source clears itself.
- Add `and retired_at is null` to the source queries in `pollOnce` (`src/poll.ts:227`), the treasury poll (`src/poll.ts:185`),
  and the YouTube channel list (`src/videos/fetch.ts:74`).
- Remove the 15 entries from `registry/sources.json`.
- Delete the Telegram fetcher, which has no source left: `src/telegram.ts`, its entry in `FETCHERS`, `test/telegram.test.ts`,
  and `test/fixtures/telegram-watcherguru.html`. Keep `src/rss.ts`, since YouTube and macro feeds use it.
- Test: seed against the test DB with a registry missing one source, assert that source has `retired_at` set and `pollOnce`'s
  source list skips it. Seed again with it restored and assert `retired_at` is null.

## Rollout

`ops/omarchy/deploy.sh` runs `fiber migrate` but not `seed`. Until seed runs, the new column is null everywhere, so nothing is
retired and polling continues as before. Run `pnpm fiber seed` on fiber-prod by hand after the deploy. Verify with
`select id from sources where retired_at is not null` (expect the 15 ids) and the poll log no longer naming them.

## Left to the builder

- Whether the `sameStory` test in `test/cost.test.ts`, which uses `prnewswire`/`theblock` only as labels, needs any change.
  It should not.
- Whether `src/eval.ts` `readPolicy` defaulting a missing id to `always` matters for old eval runs. It is read-only replay.
