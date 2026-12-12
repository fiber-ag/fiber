# X Crowd and Trends Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track what people discuss on X: a self-growing crowd of accounts, trends found from the crowd, a daily all-of-X search per topic, all under one daily dollar cap, shown as an X tab in Developer → Pipeline.

**Architecture:** A new `x_accounts` table replaces "followed entities" as the reader's input and holds per-handle cursors. A daily dollar cap is converted to an item cap and fed into the reader's existing `budgetStatus`. Two daily passes run after the hourly read in the poll process: topic search (all of X) and crowd growth. Promotion of authors to person entities runs in the pipeline before `buildXEpisodes`. The web pipeline page gets an X tab whose steps carry live lines.

**Tech Stack:** Node 26 TypeScript (type stripping), Postgres, `node:test`, pnpm, Next.js web app in `web/`.

**Spec:** `docs/superpowers/specs/2026-12-13-x-crowd-trends-design.md`

## Global Constraints

- Daily cap `FIBER_X_DAILY_USD` default `0.55`; rate `FIBER_X_USD_PER_1K` default `0.16`. Daily item cap = `min(FIBER_X_DAILY_MAX, floor(FIBER_X_DAILY_USD * 1000 / FIBER_X_USD_PER_1K))` (3,437 at defaults).
- Reader (fresh + backfill) may use at most 70% of the daily item cap until that UTC day's topic pass has run; after it, any pass may use what is left. Days are UTC.
- `x_runs.cost_usd = items * FIBER_X_USD_PER_1K / 1000` on every new row.
- Crowd: `FIBER_X_CROWD_MAX` default `1000` active accounts; at most 20 auto additions a day; at most `ceil(20/3)` = 7 from any one topic a day.
- Account filter for auto adds: followers ≥ 1,000, `isAutomated` not true, account created ≥ 90 days ago, status not `removed`.
- Topic search: `FIBER_X_TOPIC_MIN_LIKES` default `20`, `FIBER_X_TOPIC_MAX` default `50`, last 24 h, `queryType: 'Top'`, `-filter:replies`, live topics active in last 14 days.
- Dormant = no stored post in 30 days; read once per UTC day; back to `active` on next stored post.
- Auto-promoted person: id `p:x-<handle>`, `meta.x_handle`, `meta.auto = true`, **no** `entity_aliases` rows.
- Apify token only in `.env`; never in logs, errors, `x_runs`, `x_usage_checks`.
- Stage explicit files only (`git add <paths>`); never `.env`. `pnpm test` runs serially.
- Migration number `045` (044 is the latest).

## Review Focus

1. **Budget spill across passes and restarts** — a pollX run after the topic pass, or a second process start in the same UTC day, must still see today's spend from `x_runs` and never exceed the item cap. Test in Task 2.
2. **Removed accounts coming back** — `syncSeeds` / `fiber seed` / growth must never flip `removed` to anything else. Test in Tasks 1 and 6.
3. **Stranger handle casing and duplicates** — `@Foo` from search and `foo` in the crowd must be one account and one item. Test in Task 5.
4. **Topic search with a retracted or phrase-less topic** — skipped, no Apify call. Test in Task 5.
5. **Promotion of an account whose handle collides with an existing `p:x-<handle>` or an existing followed person with the same `x_handle`** — link to the existing entity, never create a second. Test in Task 7.

---

## File Structure

- `db/migrations/045_x_crowd.sql` — `x_accounts`, `x_authors`, `x_usage_checks`, `items.x_handle`, `items.likes`, cursor copy, `cost_usd` backfill.
- `src/x/posts.ts` — `XPost` gains `likes` and `author`.
- `src/x/crowd.ts` (new) — `syncSeeds`, `addAccount`, `removeAccount`, `listCrowd`, `growCrowd`, `markDormant`.
- `src/x/budget.ts` (new) — `xBudget(env)`, `topicPassRanToday(db, now)`.
- `src/x/read.ts` — reads `x_accounts`; search reader; cost estimate.
- `src/x/topic-search.ts` (new) — `searchTopicsOnce`.
- `src/x/promote.ts` (new) — `promoteAuthors`.
- `src/x/usage.ts` (new) — `checkApifyUsage`.
- `src/topics/discover.ts` — crowd input ranked by likes.
- `src/poll.ts`, `src/pipeline/run.ts`, `src/registry.ts`, `src/cli.ts`, `src/edits.ts` — wiring.
- `web/lib/pipelines/x.ts` (new), `web/lib/pipelines/index.ts`, `web/lib/pipelines/types.ts`, `web/lib/x-live.ts` (new), `web/components/PipelineDiagram.tsx`, `web/app/pipeline/page.tsx`, `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx`.

---

### Task 1: Schema, post fields, seed sync

**Files:**
- Create: `db/migrations/045_x_crowd.sql`, `src/x/crowd.ts`
- Modify: `src/x/posts.ts`, `src/registry.ts` (`seed`)
- Test: `test/x-schema.test.ts`, `test/x-posts.test.ts`, `test/x-crowd.test.ts` (new)

**Interfaces:**
- Produces:
  - table `x_accounts(handle text pk, name text, followers int, entity_id text references entities, origin text check in ('seed','auto','owner'), status text check in ('active','dormant','removed') default 'active', added_at timestamptz default now(), added_reason text, newest_at timestamptz, backfilled_to timestamptz, read_at timestamptz)`
  - table `x_authors(handle text pk, name text, followers int, automated boolean, created_at timestamptz, seen_at timestamptz default now())` — what X last told us about each author; growth and promotion read it.
  - `upsertAuthor(client, post: XPost): Promise<void>` in `src/x/crowd.ts` — upserts `x_authors` from `post.author`.
  - table `x_usage_checks(checked_at timestamptz pk default now(), cycle_start timestamptz, actual_usd numeric, estimated_usd numeric, warning text)`
  - `items.x_handle text`, `items.likes int`; index on `items(x_handle)`.
  - `XPost` adds `likes: number` and `author: { name: string; followers: number | null; automated: boolean; created_at: Date | null }`.
  - `syncSeeds(db: Db): Promise<number>` in `src/x/crowd.ts` — inserts every `entities` person with `meta.follow = 'true'` and a valid `meta.x_handle` as `origin 'seed'`, `entity_id` set; `on conflict (handle) do nothing` (never revives `removed`). Returns rows inserted.

- [ ] **Step 1: Write the failing tests**
  - `x-schema.test.ts` `'045 creates x_accounts and copies cursors'`: insert a followed entity + `x_cursors` row before running 045 (use the file's existing migrate-to-N helper pattern), then after: one `x_accounts` row with `origin='seed'`, same `newest_at`/`backfilled_to`, `entity_id` set; existing X items get `x_handle` parsed from `url` (`https://x.com/foo/status/1` → `foo`); `x_runs` rows with null `cost_usd` get `items * 0.16 / 1000`.
  - `x-posts.test.ts` `'parsePosts keeps likes and author fields'`: row with `likeCount: 42, author: { userName:'Foo', name:'Foo Bar', followers: 5000, isAutomated: false, createdAt: 'Tue Mar 01 10:00:00 +0000 2016' }` → `likes 42`, `author.name 'Foo Bar'`, `followers 5000`, `automated false`, `created_at` year 2016. Missing fields → `likes 0`, `followers null`, `automated false`, `created_at null`.
  - `x-crowd.test.ts` `'upsertAuthor keeps the latest follower count'`.
  - `x-crowd.test.ts` `'syncSeeds adds followed people and never revives removed'`: two followed entities; one handle pre-inserted as `status 'removed'` → after `syncSeeds` returns 1, removed row still `removed`.

- [ ] **Step 2: Run** `node --test test/x-schema.test.ts test/x-posts.test.ts test/x-crowd.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** the migration (cursor copy joins `x_cursors` → `entities.meta->>'x_handle'`, lowercased, `@` stripped; leave `x_cursors` in place, unused), the `parsePosts` fields (author `createdAt` is Twitter's `Date`-parsable string), `syncSeeds`, and call `syncSeeds` at the end of `seed()` in `src/registry.ts`.
- [ ] **Step 4: Run** same command — expect PASS; then `pnpm test` — expect all pass.
- [ ] **Step 5: Commit** `git add db/migrations/045_x_crowd.sql src/x/posts.ts src/x/crowd.ts src/registry.ts test/x-schema.test.ts test/x-posts.test.ts test/x-crowd.test.ts && git commit -m "feat(x): crowd table, post likes and author fields"`

### Task 2: Daily dollar cap

**Files:**
- Create: `src/x/budget.ts`
- Modify: `src/x/read.ts` (`pollX`, `budgetStatus`, `recordRun`)
- Test: `test/x-budget.test.ts` (new), `test/x-read.test.ts`

**Interfaces:**
- Produces:
  - `type XBudget = { dailyItems: number; readerShare: number; usdPer1k: number; dailyUsd: number }`
  - `xBudget(env: NodeJS.ProcessEnv): XBudget` — `dailyItems = min(FIBER_X_DAILY_MAX, floor(dailyUsd * 1000 / usdPer1k))`. **`DEFAULT_X_DAILY_MAX` changes from 2000 to 4000** so the dollar cap is what binds (3,437). `readerShare = 0.7`.
  - `topicPassRanToday(db: Db, now: number): Promise<boolean>` — exists an `x_runs` row with `pass = 'topic'` and `started_at >= UTC midnight`.
  - `estimateCost(items: number, usdPer1k: number): number`.
- `pollX` sets `ctx.dailyMax = ranToday ? dailyItems : floor(dailyItems * readerShare)`; `recordRun` writes `estimateCost(items)` when the reader returned `cost_usd: null`.

- [ ] **Step 1: Write the failing tests** in `x-budget.test.ts`:
  - `'defaults give 3437 items a day'`: `xBudget({}).dailyItems === 3437`.
  - `'FIBER_X_DAILY_MAX still caps when lower'`: `{FIBER_X_DAILY_MAX:'1000'}` → `1000`.
  - `'reader stops at 70% before the topic pass and resumes after it'` (DB): fake reader always returns 50 rows; with `x_runs` already holding 2,350 fresh items today → pollX stores ≤ 55 more (2405 = floor(3437*0.7)); insert an `x_runs` row `pass='topic'` today → next pollX may read up to 3437 total.
  - `'today’s spend survives a restart'`: two separate `pollX` calls with a fresh process context sum against the same cap (reads `x_runs`, not memory).
  - `'x_runs.cost_usd is the estimate'`: one run of 50 items → `cost_usd = 0.008`.
- [ ] **Step 2: Run** `node --test test/x-budget.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Existing `x-read.test.ts` tests that assume 2000 as the daily cap pass `FIBER_X_DAILY_MAX` explicitly or a large `FIBER_X_DAILY_USD`; update them only where they fail for that reason.
- [ ] **Step 4: Run** `node --test test/x-budget.test.ts test/x-read.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(x): daily dollar cap with reader share`.

### Task 3: Reader reads the crowd

**Files:**
- Modify: `src/x/read.ts`
- Test: `test/x-read.test.ts`

**Interfaces:**
- Consumes: `syncSeeds` (Task 1), `x_accounts`, `XPost.likes/author` (Task 1).
- Produces:
  - `type CrowdAccount = { handle: string; name: string; entity_id: string | null; origin: 'seed'|'auto'|'owner'; status: 'active'|'dormant'; newest_at: Date | null; backfilled_to: Date | null; read_at: Date | null }` replaces `FollowedPerson`.
  - Every stored X item has `x_handle` and `likes` set (`insertItem` gains trailing params `xHandle: string | null = null, likes: number | null = null`).
  - Cursors read and written on `x_accounts` (`newest_at`, `backfilled_to`, `read_at`); `x_cursors` no longer touched.

- [ ] **Step 1: Write the failing tests** (new, in `x-read.test.ts`):
  - `'the reader reads x_accounts, not entities'`: an `auto` account with no entity → its post is stored with `author_id null`, `x_handle 'foo'`, `likes` set, title `"<name> on X"`.
  - `'removed accounts are not read'`: handle absent from every query.
  - `'dormant accounts are read once per UTC day'`: two pollX calls same day → handle in queries of the first only; next UTC day → read again.
  - `'a stored post makes a dormant account active'`.
  - `'backfill only reads seed accounts'`: an `auto` account never appears in a `pass='backfill'` run.
- [ ] **Step 2: Run** `node --test test/x-read.test.ts` — new tests FAIL.
- [ ] **Step 3: Implement.** `pollX` calls `syncSeeds(db)` first (keeps existing entity-based tests working). Account query: `status in ('active','dormant')`, dormant only when `read_at` is null or before UTC midnight, order `newest_at asc nulls first, handle asc`. Keep batching, paging, stall logic unchanged. Call `upsertAuthor` for each stored post. `src/x/report.ts` reads cursors from `x_accounts` instead of `x_cursors`.
- [ ] **Step 4: Run** `node --test test/x-read.test.ts` — all PASS; `pnpm test` — PASS.
- [ ] **Step 5: Commit** `feat(x): read the crowd from x_accounts`.

### Task 4: Discovery reads the crowd, ranked by likes

**Files:**
- Modify: `src/topics/discover.ts` (`loadDiscoveryInput`)
- Test: `test/topics-discover.test.ts`

**Interfaces:**
- `loadDiscoveryInput` posts query: X items from the last 7 days joined to `x_accounts` on `items.x_handle` with `status <> 'removed'`, ordered `likes desc nulls last, published_at desc`; filled until `MAX_INPUT_CHARS` (300,000), then sorted back to time order for the prompt. `author_id` in `DiscoveryPost` becomes the handle key (`'x:'+handle`) when the item has no `author_id`.
- `minAuthors` input = count of distinct `x_handle` that posted in the window (not crowd size).
- Logs `topics: input N posts, M left out by the cap` when M > 0.

- [ ] **Step 1: Write the failing tests:**
  - `'discovery input includes auto crowd posts with no entity'`.
  - `'the char cap keeps the most-liked posts'`: three posts whose bodies are each 150,001 chars (only one fits under 300,000); likes 1, 50, 10 → the input holds exactly the 50-like post.
  - `'author bar counts accounts that posted, not crowd size'`: crowd 600 accounts, 3 posted → `ctx.minAuthors === 2`.
- [ ] **Step 2: Run** `node --test test/topics-discover.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(topics): discover from the crowd, most-liked first`.

### Task 5: Topic search across all of X

**Files:**
- Create: `src/x/topic-search.ts`
- Modify: `src/x/read.ts` (export a search reader)
- Test: `test/x-topic-search.test.ts` (new)

**Interfaces:**
- Produces:
  - `type Searcher = (query: string, maxItems: number) => Promise<{ raw: unknown[]; cost_usd: number | null }>`
  - `apifySearcher(env): Searcher` in `read.ts` — same endpoint and Bearer header as `apifyReader`, body `{ searchTerms: [query], queryType: 'Top', maxItems }`, same token redaction. Share one private `callActor(body)`.
  - `buildTopicQuery(phrases: string[], minLikes: number, since: Date): string` → `("p1" OR "p2") min_faves:20 -filter:replies since:<formatXTime>`; ≤ 500 chars (drop trailing phrases to fit).
  - `searchTopicsOnce(db: Db, opts?: { search?: Searcher; now?: () => number; env?: NodeJS.ProcessEnv }): Promise<{ topics: number; stored: number; dropped: number; capped: boolean }>`
- Behavior: no-op if `topicPassRanToday`. Topics = `entities type='topic'`, `meta.status` not `retracted`, with ≥1 alias, with an `about` edge or new item in the last 14 days, ordered by latest activity desc. Per topic: one `x_runs` row `pass='topic'`, `handles = ['topic:'+id]`. Budget: remaining = `dailyItems - used today` (all passes). Keep only `post`/`quote` kinds whose body matches one of the topic's aliases (use `buildMatcher`); store via `insertItem` with `x_handle`, `likes`, `author_id` = the crowd account's `entity_id` if present else null, and `upsertAuthor` each kept author (Task 1). Strangers are **not** added to `x_accounts` here; growth (Task 6) decides.
  - If no topic qualifies, still write one `x_runs` row `pass='topic', items 0` so the reader's 70% hold lifts.

- [ ] **Step 1: Write the failing tests:**
  - `'buildTopicQuery quotes phrases and stays under 500 chars'`.
  - `'one search per live topic, retracted and alias-less topics skipped'`: fake searcher records queries → exactly the live topic's query.
  - `'posts not matching a phrase are dropped'`.
  - `'@Foo and foo are one account and one item'`: the same post returned for two topics → one item, `x_handle 'foo'`, one `x_authors` row.
  - `'runs once per UTC day and writes a pass=topic row even with no topics'`.
  - `'stops when the daily item cap is used'`: `x_runs` already at cap - 30 → only the first topic searched with `maxItems 30`, `capped true`.
- [ ] **Step 2: Run** `node --test test/x-topic-search.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; `pnpm test` — PASS.
- [ ] **Step 5: Commit** `feat(x): daily topic search across all of X`.

### Task 6: Crowd growth, dormancy, owner controls

**Files:**
- Modify: `src/x/crowd.ts`, `src/cli.ts`, `src/edits.ts`
- Test: `test/x-crowd.test.ts`

**Interfaces:**
- Produces (in `src/x/crowd.ts`):
  - `growCrowd(db: Db, opts?: { now?: () => number; env?: NodeJS.ProcessEnv }): Promise<{ added: string[]; skipped: number }>` — candidates = authors of `pass='topic'` items stored today (join `items.x_handle` → `x_authors`), ranked by `likes desc`; filter per Global Constraints; at most 20 per day (count `origin='auto' and added_at >= UTC midnight`), at most 7 per topic (topic = the alias-matched topic of the item, via `item_mentions`), stop when active count ≥ `FIBER_X_CROWD_MAX`; also stop when the reader used ≥ 90% of its share on each of the last 3 UTC days. Insert `origin 'auto'`, `added_reason = 'topic <id>: <item url>'`.
  - `markDormant(db, now): Promise<number>` — active accounts with `newest_at` (or `added_at` if null) older than 30 days → `dormant`.
  - `addAccount(db, handle, a: Actor)`, `removeAccount(db, handle, a: Actor)` — each writes a revision via `revise(tx, a, 'add_x_account' | 'remove_x_account', 'x_accounts', handle, before, after)`; `addAccount` on a `removed` row sets it `active`, `origin 'owner'`.
  - `listCrowd(db): Promise<{ handle; origin; status; added_at; added_reason }[]>`.
- `src/edits.ts` undo: `remove_x_account` → restore `before.status`; `add_x_account` → if `before` null delete the row, else restore `before.status`/`origin`.
- CLI: `fiber x crowd list | add @HANDLE --reason TEXT | remove @HANDLE --reason TEXT`; add to the usage string.

- [ ] **Step 1: Write the failing tests:**
  - `'growth adds top authors that pass the filter'`: authors with followers 500 / automated / age 30 days / removed are skipped; a good one added with reason naming the topic.
  - `'at most 20 a day and 7 per topic'`: 30 good authors on one topic → 7 added.
  - `'growth stops at FIBER_X_CROWD_MAX'`.
  - `'removed accounts are never re-added by growth'`.
  - `'markDormant after 30 days'`.
  - `'remove then undo restores active'`; `'add of a removed handle sets owner/active'`.
- [ ] **Step 2: Run** `node --test test/x-crowd.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(x): crowd growth, dormancy and owner controls`.

### Task 7: Promotion to speaker, pipeline wiring

**Files:**
- Create: `src/x/promote.ts`
- Modify: `src/pipeline/run.ts`, `src/poll.ts`
- Test: `test/x-promote.test.ts` (new), `test/x-read.test.ts` (poll wiring)

**Interfaces:**
- Produces: `promoteAuthors(db: Db): Promise<{ promoted: number; linked: number }>` — for X items with `triage = 'in'`, `author_id is null`, `x_handle` set: find entity by (a) `x_accounts.entity_id`, else (b) `entities` person whose lowercased `meta->>'x_handle'` = handle, else (c) create `p:x-<handle>` (`type 'person'`, `name` from `x_authors.name` or handle, `meta {x_handle, auto: true}`, no aliases; `on conflict (id) do nothing`). Set `items.author_id`, and `x_accounts.entity_id` when the account exists.
- `pipelineOnce` calls `promoteAuthors(db)` right before `buildXEpisodes(db)` (inside the same `limit !== 0` block, its own try/catch logging `pipeline promote:`).
- `startPollX` in `src/poll.ts`: after `pollX`, run `searchTopicsOnce`, then `growCrowd`, then `markDormant`, then `checkApifyUsage` (Task 8; until it exists, leave the call out), each in its own catch, logging `x topics:`/`x crowd:`.

- [ ] **Step 1: Write the failing tests:**
  - `'a triaged-in stranger post gets a new auto person with no aliases'`.
  - `'an existing followed person with the same x_handle is linked, not duplicated'`.
  - `'an existing p:x-<handle> is reused'`.
  - `'triage out posts are not promoted'`.
  - `'an auto-promoted person with no claims is not in the People list'`: call `web/lib/people.ts` `listTopics`-style people query used by `/people` (the edges-joined query at line ~71) → absent. If that query is web-only, assert with the same SQL in the test.
  - Poll wiring: `'pollOnce with awaitX runs topic search and growth once per UTC day'`.
- [ ] **Step 2: Run** `node --test test/x-promote.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; `pnpm test` — PASS.
- [ ] **Step 5: Commit** `feat(x): promote authors to speakers and wire daily passes`.

### Task 8: Apify usage check

**Files:**
- Create: `src/x/usage.ts`
- Modify: `src/poll.ts`, `src/x/report.ts`
- Test: `test/x-usage.test.ts` (new)

**Interfaces:**
- Produces: `checkApifyUsage(db: Db, opts?: { fetch?: typeof fetch; now?: () => number; env?: NodeJS.ProcessEnv }): Promise<{ actual: number; estimated: number; warning: string | null } | null>` — once per UTC day (skip if an `x_usage_checks` row exists today). GET `https://api.apify.com/v2/users/me/usage/monthly` with Bearer; `actual = data.totalUsageCreditsUsdAfterVolumeDiscount`; `cycle_start = data.usageCycle.startAt`; `estimated = sum(x_runs.cost_usd) since cycle_start`. `warning = 'apify usage $A is more than 20% above estimate $E; raise FIBER_X_USD_PER_1K'` when `actual > estimated * 1.2`. Insert one row; `console.log` the warning. Errors redact the token like `apifyReader`.
- `fiber x report` prints the latest check line.

- [ ] **Step 1: Write the failing tests:** `'writes one row per day'`, `'warns above 20%'` (actual 1.30, estimated 1.00), `'no warning within 20%'`, `'token never appears in a thrown error'`.
- [ ] **Step 2: Run** `node --test test/x-usage.test.ts` — FAIL.
- [ ] **Step 3: Implement; add the call to `startPollX` after `markDormant`.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(x): daily Apify usage check against estimate`.

### Task 9: Developer view — X tab and Monitor node

**Files:**
- Create: `web/lib/pipelines/x.ts`, `web/lib/x-live.ts`
- Modify: `web/lib/pipelines/types.ts`, `web/lib/pipelines/index.ts`, `web/components/PipelineDiagram.tsx`, `web/app/pipeline/page.tsx`, `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx`
- Test: `web/lib/pipelines/pipelines.test.ts`, `web/lib/x-live.test.ts` (new), `web/lib/monitor.test.ts`

**Interfaces:**
- `Step` gains optional `live?: string` (a key into the live map).
- `X: Pipeline` with `id: "x"`, `label: "X"`, summary "What people discuss on X: a growing crowd is read hourly, trends become topics, and each topic is searched across X once a day.", steps in this order with `live` keys: Crowd (`in`, `crowd`), Read posts (`read`), Find trends (`trends`), Topics (`topics`), Topic search (`search`), Grow crowd (`grow`), Opinions to claims (`claims`), Predictions and records (`out`, `records`). Each `produces` lists real tables/columns (`x_accounts`, `x_runs`, `items`, `entities`, `x_authors`, `claims`, `speaker_predictions`), checked by the existing test.
- `xLive(db = pool): Promise<Record<string, { line: string; tone: "live" | "warn" | "idle" }>>` in `web/lib/x-live.ts`. Lines:
  - crowd: `"<active> active · <dormant> dormant · <removed> removed · +<auto today> today"`
  - read: `"<runs today> runs · <items today> posts · $<cost today> of $<cap> · last <ago>"`; tone `warn` when today's last run has an error.
  - trends: `"last call <ago> · <created today> topics created · $<cost>"` from `llm_calls step='topics'`.
  - topics: `"<live> live · <retracted> retracted"`.
  - search: `"<topics searched today> topics · <posts> posts · $<cost>"`.
  - grow: `"<added today> added today · <auto total> auto"`.
  - claims: `"<promoted total> auto speakers · <X claims 24h> claims in 24h"`.
  - records: `"<predictions> predictions from X speakers"`.
  - Any step: last `x_usage_checks.warning` shown on `read` with tone `warn`.
- `PipelineDiagram` takes optional `live` prop and renders the line under `step.does` (tone colors from existing tokens). `/pipeline` fetches `xLive()` only when `section=x`.
- Monitor: replace the `"X via Grok"` planned node with `{ id: "x", title: "X", job: "Crowd posts hourly; trends become topics; topics searched daily", tone, status, detail: "<posts today> posts · $<cost today>" }` from a new `x_items_day`/`x_cost_day` pair in `web/lib/monitor.ts`, clicking through to `/pipeline?section=x`.

- [ ] **Step 1: Write the failing tests:**
  - `pipelines.test.ts` `'the x pipeline starts with its input and ends with its output'` (mirror the stream test); the existing columns test now covers X tables.
  - `x-live.test.ts` `'xLive lines from seeded rows'`: seed `x_accounts` (3 active, 1 removed), two `x_runs` today (50 + 30 items, one with error) → `crowd.line` starts `"3 active"`, `read.line` contains `"80 posts"` and `"$0.0128"`, `read.tone === "warn"`.
  - `monitor.test.ts`: the `x` stats keys exist.
- [ ] **Step 2: Run** `pnpm --dir web test` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --dir web test` and `pnpm --dir web build` — PASS. Open `http://localhost:3100/pipeline?section=x` and `/monitor`; both render with live lines.
- [ ] **Step 5: Commit** `feat(web): X pipeline tab with live lines; live X node on Monitor`.

### Task 10: First real run (controller)

- [ ] `pnpm fiber migrate`, then `pnpm fiber x crowd list` — 138 seed accounts.
- [ ] One `pnpm fiber poll --once` with the real token; check `x_runs` cost total today ≤ $0.55 and a `pass='topic'` row exists.
- [ ] `pnpm fiber pipeline --once`; check promoted authors and claims; open `/pipeline?section=x`.
- [ ] Record numbers in the ledger.
