# Follow People on X: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fiber reads the X posts of followed people through Apify, turns them into claims attributed to their author, measures the moves after them, counts them in each person's record, and links new current-event topics to markets.

**Architecture:** A new `src/x/` module reads posts in batched Apify runs behind a small reader interface, stores each post as an `items` row with its author, and builds one episode per author per batch with one span per post, so the existing arguments, moves and verdict stages run on them. The author is written onto each span as its verified voice, so `mergeArguments` enforces it and files `speaker_source: 'author'`. Hit-rate views are widened from video predictions to every first-hand claim, and resolve stops merging claims across speakers.

**Tech Stack:** Node 26 TypeScript (type stripping, no build), `node:test`, Postgres via `pg`, Apify REST API through `fetch`.

**Spec:** `docs/superpowers/specs/2026-12-11-follow-people-design.md` (steps 0 to 2 of its Sequencing).

## Global Constraints

- The author is the speaker. No claim's quote may come from a retweet or from the quoted post of a quote post.
- Retweets and replies produce nothing in this plan.
- The Apify token lives only in `.env` as `APIFY_TOKEN`; never in the repo, logs or `x_runs`.
- A newly followed person's first read goes back 90 days.
- Daily result cap: `FIBER_X_DAILY_MAX` (default 5000 posts). Reaching it stops the reader until the next UTC day and sets the source's `poll_error`.
- Reader cadence: `FIBER_X_EVERY_MS` (default 900000, 15 minutes), throttled inside `poll` like `pollTreasury`.
- A person's record counts claims in their own words only: X posts (`speaker_source: 'author'`), video claims as today, article claims with `attribution: 'primary'` and a speaker. `reported` never counts. Edges carrying `merged_from` never count.
- Topic-to-market mappings are drafted by the implementer and merged only after the owner reviews them.
- Tests run against Postgres with `pnpm test` (`TEST_DATABASE_URL`, default `postgres://localhost:5432/fiber_test`). DB tests use `withSchema` from `test/schema.ts`.
- Next migration number is `039`.
- Links to X Spaces stay in the post body. There is no appearance table yet; the audio plan scans stored posts for Spaces links.

## Review Focus

1. **Backfilled posts older than 7 days.** `pipeline` defaults to `--max-age-days 7` and `moves` keeps only `RETENTION_DAYS = 8`, so a 90-day backfill would be stored and never argued or measured. X episodes must be exempt from the age cutoff, and the backfill runbook step runs `moves --backfill`. Test in Task 4.
2. **A quote post whose quoted text names a market.** The quoted text must not be in any span. Test in Task 2.
3. **A handle with no posts in the window, or a run that returns nothing.** The cursor must not move backwards or jump to "now" past unread posts. Test in Task 3.
4. **The same post returned by two overlapping runs.** One item, one span, no duplicate claim. Test in Task 3.
5. **A followed entity whose `x_handle` changes case or has a leading `@`.** Matching an Apify author back to the entity must be case-insensitive and strip `@`. Test in Task 2.

---

### Task 0: Spike — pick the Apify actor (throwaway)

Needs the owner's `APIFY_TOKEN`. The script is throwaway and is not committed; the fixture and the findings are.

**Files:**
- Create (scratch, not committed): a script in the session scratchpad.
- Create: `test/fixtures/x/apify-posts.json`
- Create: `docs/x-actor-spike.md`

- [ ] **Step 1:** Pick 20 handles from person entities with `meta.x_handle`, mixing heavy posters (`elonmusk`, `saylor`) and light ones.
- [ ] **Step 2:** Run both actors for the same 48-hour window: `apidojo/tweet-scraper` (`searchTerms: ["from:a OR from:b ... since:… until:…"]`, `sort: "Latest"`) and `kaitoeasyapi/twitter-x-data-tweet-scraper-pay-per-result-cheapest` (its equivalent search input). Use the synchronous endpoint `POST https://api.apify.com/v2/acts/{actor}/run-sync-get-dataset-items?token=…`.
- [ ] **Step 3:** For 5 of the handles, count original posts on x.com in the same window by hand. Record per actor: posts returned versus x.com, whether retweets, replies and quote posts are flagged, the field holding the quoted post, the author handle field, the timestamp field, billed cost.
- [ ] **Step 4:** Write `docs/x-actor-spike.md`: the table from Step 3, the actor picked, its exact input shape, the maximum handles per query that worked.
- [ ] **Step 5:** Save about 30 raw items from the picked actor to `test/fixtures/x/apify-posts.json`, including at least one retweet, one reply, one quote post and one plain post. Strip nothing.
- [ ] **Step 6: Commit**

```bash
git add docs/x-actor-spike.md test/fixtures/x/apify-posts.json
git commit -m "docs(x): pick the Apify actor from a 20-handle spike"
```

---

### Task 1: Schema, X source and the followed list

**Files:**
- Create: `db/migrations/039_x_posts.sql`
- Modify: `registry/sources.json` (add the `x` source)
- Modify: `registry/entities.json` (`meta.follow: true` on persons with `meta.x_handle`)
- Test: `test/x-schema.test.ts`

**Interfaces:**
- Produces: `items.author_id text references entities` (null for every non-X item); table `x_cursors (entity_id text primary key references entities, newest_at timestamptz not null, read_at timestamptz not null default now())`; table `x_runs (id bigserial primary key, started_at timestamptz not null default now(), actor text not null, handles text[] not null, since timestamptz not null, items int not null default 0, cost_usd numeric, error text)`; source row `{ "id": "x", "kind": "x", "url": "https://x.com", "tier": 2 }`.

- [ ] **Step 1: Write the failing test** `test/x-schema.test.ts` → `x tables accept a post item with its author`: inside `withSchema('x_schema', …)` insert source `x`, entity `p:ann`, an item with `author_id = 'p:ann'`, a cursor and a run; assert `select author_id from items` returns `'p:ann'` and that inserting an `x_cursors` row for a missing entity throws.
- [ ] **Step 2: Run** `node --test test/x-schema.test.ts`. Expected: FAIL, column `author_id` does not exist.
- [ ] **Step 3: Write `039_x_posts.sql`** with the three changes above, add the `x` source to `registry/sources.json`, and set `"follow": true` in `meta` for every person in `registry/entities.json` that has `x_handle` (my call until the owner supplies a list).
- [ ] **Step 4: Run** `node --test test/x-schema.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add db/migrations/039_x_posts.sql registry/sources.json registry/entities.json test/x-schema.test.ts
git commit -m "feat(x): post items carry their author; cursors and runs; follow list"
```

---

### Task 2: Parse posts

**Files:**
- Create: `src/x/posts.ts`
- Test: `test/x-posts.test.ts`

**Interfaces:**
- Consumes: the fixture from Task 0.
- Produces:
  - `type XPost = { id: string; url: string; handle: string; text: string; created_at: Date; kind: 'post' | 'quote' | 'reply' | 'retweet'; quoted_url: string | null }`
  - `parsePosts(raw: unknown[]): { posts: XPost[]; skipped: string[] }` (bad rows go to `skipped` with a reason, never throw)
  - `normHandle(h: string): string` (lowercase, strips a leading `@`)
  - `postItem(p: XPost, authorName: string): FeedItem`: `url` is `https://x.com/<handle>/status/<id>`; `title` is `` `${authorName} on X` ``; `body` is `p.text` only, plus `` `\n\n(quoting ${quoted_url})` `` for a quote post; `published_at` is `p.created_at`.

- [ ] **Step 1: Write the failing tests** in `test/x-posts.test.ts`:
  - `parsePosts reads the fixture`: every fixture item lands in `posts` or `skipped`; the retweet has `kind: 'retweet'`, the reply `'reply'`, the quote `'quote'` with a non-null `quoted_url`.
  - `a quote post body holds none of the quoted text`: for the fixture quote post, `postItem(...).body` does not include any 20-character slice of the quoted post's text.
  - `normHandle`: `normHandle('@Saylor') === 'saylor'`.
  - `postItem url and time`: for a fixed `XPost` `{ id: '1', handle: 'saylor', created_at: new Date('2026-12-01T10:00:00Z'), … }` the item URL is `'https://x.com/saylor/status/1'` and `published_at` equals that date.
- [ ] **Step 2: Run** `node --test test/x-posts.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/x/posts.ts`** against the field names recorded in `docs/x-actor-spike.md`.
- [ ] **Step 4: Run** `node --test test/x-posts.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/x/posts.ts test/x-posts.test.ts
git commit -m "feat(x): parse Apify posts into post items"
```

---

### Task 3: Read followed people on a schedule

**Files:**
- Create: `src/x/read.ts`
- Modify: `src/poll.ts` (`insertItem` gains `authorId`; `pollOnce` calls `pollX`)
- Modify: `.env.example` (`APIFY_TOKEN=`, `FIBER_X_ACTOR=`, `FIBER_X_DAILY_MAX=5000`, `FIBER_X_EVERY_MS=900000`)
- Test: `test/x-read.test.ts`

**Interfaces:**
- Consumes: `XPost`, `parsePosts`, `postItem`, `normHandle` (Task 2); `x_cursors`, `x_runs`, `items.author_id` (Task 1); `insertItem`, `markPolled`, `buildMatcher`, `loadAliases`.
- Produces:
  - `type Reader = (handles: string[], since: Date, maxItems: number) => Promise<{ raw: unknown[]; cost_usd: number | null }>`
  - `apifyReader(env?: NodeJS.ProcessEnv): Reader` (reads `APIFY_TOKEN` and `FIBER_X_ACTOR`; builds the input shape recorded in the spike; throws on a non-2xx with the status, never the token)
  - `pollX(db: Db, opts?: { read?: Reader; now?: () => number; env?: NodeJS.ProcessEnv }): Promise<{ runs: number; stored: number; dropped: number; capped: boolean }>`
  - `insertItem(client, sourceId, id, item, match, sessionId = null, authorId: string | null = null)`

Rules `pollX` must keep:
- Followed = person entities with `meta->>'follow' = 'true'` and a non-empty `meta->>'x_handle'`.
- `since` for a batch = the smallest `x_cursors.newest_at` in it; a person with no cursor uses `now - 90 days`.
- Batches hold at most the handles-per-query found in the spike.
- `maxItems` for a run = what is left of `FIBER_X_DAILY_MAX` today (sum of `x_runs.items` since UTC midnight); at 0, no run, `markPolled(db, 'x', 'daily cap reached')`, `capped: true`.
- Only `kind` `post` or `quote` are stored; others count as `dropped`. Posts from a handle not on the followed list are dropped.
- Items are inserted with `author_id` and triaged by their content alone (no publisher entity), so posts that mention nothing tracked are `out`.
- A person's cursor moves to their newest stored post's `created_at`, in the same transaction as the items; never backwards, never when nothing was stored for them.
- Every run writes an `x_runs` row (with `error` on failure).

- [ ] **Step 1: Write the failing tests** in `test/x-read.test.ts`, each in `withSchema`, with a fake `Reader` returning fixture-shaped rows:
  - `a followed person's post becomes an item with its author`: one plain post → one `items` row, `author_id = 'p:ann'`, `source_id = 'x'`.
  - `retweets and replies store nothing`: returns `{ stored: 0, dropped: 2 }`.
  - `first read goes back 90 days`: with `now` fixed at `2026-12-11T00:00:00Z`, the fake reader receives `since` equal to `2026-09-12T00:00:00Z`.
  - `the cursor moves only forward and only after storing`: a run returning nothing leaves the cursor as it was; a run whose insert throws leaves it as it was; a run storing a post at `T` sets it to `T`.
  - `an overlapping run stores a post once`: the same post in two runs → one item.
  - `the daily cap stops the reader`: with `FIBER_X_DAILY_MAX=1` and one stored item today, the reader is not called, `capped` is true, `sources.poll_error` for `x` is `'daily cap reached'`.
- [ ] **Step 2: Run** `node --test test/x-read.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/x/read.ts`** and the `insertItem` parameter; call `pollX` from `pollOnce` after `pollTreasury`, throttled by `FIBER_X_EVERY_MS` and skipped when `APIFY_TOKEN` is unset; a `pollX` failure is logged and never stops `pollOnce`.
- [ ] **Step 4: Run** `node --test test/x-read.test.ts test/poll.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/x/read.ts src/poll.ts .env.example test/x-read.test.ts
git commit -m "feat(x): read followed people's posts through Apify in poll"
```

---

### Task 4: Episodes with the author as speaker

**Files:**
- Create: `src/x/episodes.ts`
- Modify: `src/pipeline/arguments.ts:19` (`EpisodeInput.episode` gains `author?: { id: string; name: string } | null`), and the prompt input near line 170 (one line `Author (X post): <name> [<id>]` when set)
- Modify: `src/pipeline/run.ts` (`loadEpisodeInput` selects `person_id` and sets `episode.author`; candidates include span voices; `PENDING_EPISODES_SQL` skips the age cutoff for episodes of source `x`)
- Modify: `src/pipeline/merge.ts:19,46` (`speaker_source` may be `'author'`)
- Modify: `src/cli.ts` (pipeline calls `buildXEpisodes` before arguing articles)
- Test: `test/x-episodes.test.ts`, `test/merge.test.ts`

**Interfaces:**
- Consumes: `items.author_id` (Task 1).
- Produces: `buildXEpisodes(db: Db): Promise<{ episodes: number; spans: number }>`, which takes triaged-in `x` items with no episode, groups them by author ordered by `published_at`, cuts each group into chunks of at most `MAX_SPANS` (40), and writes one `article` episode per chunk: title `` `${name} on X` ``, `published_at` = first post, one span per post with `said_at` = post time, `person_id` = author, `person_evidence = 'x post author'`, `person_confidence = 1`, offsets into `` `${title}\n\n${posts joined by '\n\n'}` ``, plus `episode_items` for every post and `span_mentions` from the matcher.
- `ReadyClaim.evidence[].speaker_source: 'title' | 'transcript' | 'author' | null`; `'author'` when the speaker equals `input.episode.author?.id`.

- [ ] **Step 1: Write the failing tests:**
  - `test/x-episodes.test.ts` → `posts become one episode per author with the author on every span`: 3 posts by `p:ann`, 1 by `p:bob` → 2 episodes; every span's `person_id` is its author; each span's text equals its post body; span `said_at` equals post time.
  - `test/x-episodes.test.ts` → `more than 40 posts split into chunks`: 41 posts → 2 episodes of 40 and 1 spans.
  - `test/x-episodes.test.ts` → `a 30-day-old post episode is still pending`: the episode built from a post dated 30 days ago is returned by `pendingEpisodeCount(db, version, 7)` (count 1).
  - `test/merge.test.ts` → `evidence spoken by the post author is filed as author`: an `EpisodeInput` with `episode.author = { id: 'p:ann', … }`, a span with `person_id: 'p:ann'`, a primary evidence by `p:ann` → `speaker_source: 'author'`.
  - `test/merge.test.ts` → `primary evidence naming someone else in a post is dropped`: same input, evidence speaker `p:bob` → claim dropped with `speaker p:bob is not the voice of span 0`.
- [ ] **Step 2: Run** `node --test test/x-episodes.test.ts test/merge.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `buildXEpisodes`, the `EpisodeInput`, `loadEpisodeInput`, pending-SQL and `mergeArguments` changes, and the CLI call.
- [ ] **Step 4: Run** `pnpm test`. Expected: PASS, including the existing `arguments`, `pipeline` and `episodes` tests.
- [ ] **Step 5: Commit**

```bash
git add src/x/episodes.ts src/pipeline/arguments.ts src/pipeline/run.ts src/pipeline/merge.ts src/cli.ts test/x-episodes.test.ts test/merge.test.ts
git commit -m "feat(x): one episode per author's posts, the author as verified speaker"
```

---

### Task 5: Records count every first-hand claim

**Files:**
- Create: `db/migrations/040_speaker_predictions.sql`
- Modify: `web/lib/predictions.ts:42-62` (read `speaker_predictions` instead of `video_predictions`)
- Test: `test/hit-rates.test.ts`

**Interfaces:**
- Produces: view `speaker_predictions` with the columns of `video_predictions` plus `source_kind` (`'video'`, `'x'` or `'article'`); `counts` is true when:
  - a video claim: today's rule (review passed and a speaker with `speaker_source`);
  - an X claim: primary evidence with `speaker_source = 'author'`;
  - an article claim: primary evidence with a `speaker_id`;
  - and in every case the speaker edge has no `merged_from`.
- `speaker_hit_rates` is redefined over `speaker_predictions` with the same columns. `video_predictions` stays for `src/videos/report.ts`.

- [ ] **Step 1: Write the failing tests** in `test/hit-rates.test.ts`, keeping the existing test:
  - `an X prediction counts for its author`: an X claim with `speaker_source: 'author'` and verdict `true` → `speaker_hit_rates` for `p:ann` has `settled 1, hits 1`.
  - `a reported article claim does not count`: `attribution: 'reported'` → not in `settled`.
  - `a merged-in claim does not count for the merged speaker`: evidence with `merged_from` → not counted.
- [ ] **Step 2: Run** `node --test test/hit-rates.test.ts`. Expected: new tests FAIL; the existing one passes.
- [ ] **Step 3: Write the migration** and switch `web/lib/predictions.ts`.
- [ ] **Step 4: Run** `pnpm test` and `pnpm --dir web test`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add db/migrations/040_speaker_predictions.sql web/lib/predictions.ts test/hit-rates.test.ts
git commit -m "feat(records): hit rates count every first-hand claim, X posts included"
```

---

### Task 6: Resolve never merges across speakers

**Files:**
- Modify: `src/pipeline/resolve.ts:71,77-97,100-120` (`ClaimCard.evidence[]` gains `speaker_id: string | null`; `checkPair` adds a reason)
- Test: `test/resolve.test.ts`

**Interfaces:**
- `checkPair` returns `pair <a>:<b>: speakers differ` when both claims have at least one primary-evidence `speaker_id` and the two sets share none. A pair where either side has no primary speaker is unaffected.

- [ ] **Step 1: Write the failing test** `checkPair refuses a merge across speakers`: two cards equal in every field, evidence primary `p:ann` versus primary `p:bob`, verdict `same` → result includes `'pair 1:2: speakers differ'`; the same cards with `p:ann` on both → `[]`.
- [ ] **Step 2: Run** `node --test test/resolve.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the `speaker_id` field in `loadCard` (from `e.meta->>'speaker_id'`) and the `checkPair` rule.
- [ ] **Step 4: Run** `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/pipeline/resolve.ts test/resolve.test.ts
git commit -m "fix(resolve): keep each speaker's claim when two people say the same thing"
```

---

### Task 7: Current-event topics reach markets (owner review gate)

**Files:**
- Modify: `registry/entities.json` (new `t:*` topics with `word_ci` aliases and `meta.market`)
- Modify: `src/move-math.ts:38-47` (`macroProxies` entries for the new markets)
- Test: `test/signal-moves.test.ts`

**Interfaces:**
- Topics and their markets (draft, owner reviews):
  - `t:post-quantum`, market `post-quantum` → `coin:bitcoin`, `coin:ethereum`
  - `t:chip-export-controls`, market `chip-export-controls` → `coin:<NVIDIA xStock id>`, `cat:artificial-intelligence`
  - `t:ai-policy`, market `ai-policy` → `cat:artificial-intelligence`
- The NVIDIA xStock id is the exact `id` from CoinGecko `GET /coins/list` (find it with the project's cached client; do not guess). If CoinGecko has none, drop that target and note it in the PR.

- [ ] **Step 1: Write the failing test** `new topics map to their reviewed targets`: `moveTargets(['post-quantum'])` deep-equals `['coin:bitcoin', 'coin:ethereum']`; `moveTargets(['ai-policy'])` deep-equals `['cat:artificial-intelligence']`.
- [ ] **Step 2: Run** the test. Expected: FAIL (`[]`).
- [ ] **Step 3: Look up the xStock id,** add the three `macroProxies` entries and the three topic entities with aliases (for example `post-quantum`, `quantum computing`, `quantum threat`; `export controls`, `chip exports`; `AI policy`, `AI regulation`).
- [ ] **Step 4: Run** `pnpm test`. Expected: PASS. Then `pnpm fiber seed` against the dev DB and confirm the three topics exist.
- [ ] **Step 5: Commit on its own branch and open a PR for owner review.** It does not merge without the owner's approval.

```bash
git add registry/entities.json src/move-math.ts test/move-math.test.ts
git commit -m "feat(topics): post-quantum, chip export controls and AI policy reach markets"
```

---

### Task 8: Spend and coverage report, then the first real run

**Files:**
- Modify: `src/cli.ts` (`fiber x report`)
- Create: `src/x/report.ts`
- Test: `test/x-report.test.ts`

**Interfaces:**
- `xReport(db: Db, days = 7): Promise<{ per_day: { day: string; items: number; cost_usd: number }[]; per_person: { entity_id: string; handle: string; stored: number; newest_at: Date | null }[]; capped_days: string[] }>`
- `fiber x report` prints it and lists, for 5 random followed people, their stored post URLs from the last 24 hours, so the owner can compare against x.com by hand.

- [ ] **Step 1: Write the failing test** `xReport sums runs per day and posts per person` with two `x_runs` rows on one day (`items` 3 and 2, `cost_usd` 0.01 and 0.02) → `per_day[0]` is `{ items: 5, cost_usd: 0.03 }`.
- [ ] **Step 2: Run** `node --test test/x-report.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `xReport` and the CLI command.
- [ ] **Step 4: Run** `pnpm test`. Expected: PASS.
- [ ] **Step 5: First real run (dev DB).** Set `APIFY_TOKEN` and `FIBER_X_ACTOR`, run `pnpm fiber seed`, `pnpm fiber poll --once`, `pnpm fiber pipeline --once --limit 20`, then `pnpm fiber moves --backfill` (backfilled posts are older than `RETENTION_DAYS`). Check: a followed person's post appears as a claim whose evidence has `speaker_source = 'author'`; a retweet by them produced no item; `fiber x report` shows the run's cost.
- [ ] **Step 6: Commit**

```bash
git add src/x/report.ts src/cli.ts test/x-report.test.ts
git commit -m "feat(x): report spend per day and posts per person"
```
