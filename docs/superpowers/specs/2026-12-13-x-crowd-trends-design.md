# X crowd and trends: track what people discuss on X

Date: 2026-12-13. Status: draft for owner approval.
Builds on: `2026-12-11-follow-people-design.md` (X reader) and `2026-12-12-topic-discovery-design.md` (topic discovery).

## Intent

The owner wants Fiber to track what people talk about and discuss on X, not a fixed list of topics or a fixed list of people. The flow they asked for:

1. Find what is trending and most discussed on X.
2. Turn those trends into topics.
3. Collect everyone's opinions and talk about each topic. Predictions are good to have, not required.

Topics must stay flexible so Fiber is not biased toward subjects someone picked. The owner also wants the whole X flow shown in the Developer section, with what each step does and how it is doing, for monitoring.

## What exists today (and the gap)

- The reader (`src/x/read.ts`) reads posts only from the 138 people marked `meta.follow = true` in `registry/entities.json` (a git-tracked file). Posts from anyone else are dropped.
- Topic discovery (`src/topics/discover.ts`) creates topics from what those 138 people posted in the last 7 days.
- So the follow list decides both what can trend and whose opinions count. That is the bias the owner wants removed.
- `/pipeline` (Developer) shows the stream pipeline only. `/monitor` shows X as "X via Grok, planned".
- Each post the Apify actor returns already carries `likeCount`, `retweetCount`, `viewCount` and an `author` object with `name`, `followers`, `isAutomated` and `createdAt` (see `test/fixtures/x/apify-posts.json`). `parsePosts` drops them today; it will keep likes and the author fields. No extra lookup is needed.
- The 138 post about 100 times a day in total (715 posts in the last 7 days), about $0.016 a day to read. Reading is cheap; the crowd can grow a lot within the cap.
- `x_runs.cost_usd` is always null: the sync endpoint returns no cost. Measured rate: $0.50 of Apify usage for 3,187 posts over 85 runs, about $0.16 per 1,000 posts.

## Decisions the owner made

- Trends come from both sources: (B) what a large crowd discusses, then later (A) X's own trending list. **This spec builds B. A is phase 2**, a separate spec once its scraper's cost is known.
- Design for about $20–35 a month. Until **2026-12-29** (CoinGecko winners 2026-12-22 plus a week), spend at most **$0.55 a day**, which keeps the Apify free plan ($10 monthly limit on this account, about $9.50 left in the cycle ending 2027-01-10).
- The crowd lives in its own database table (option B below), not in `registry/entities.json`.

## Goals

- A crowd of X accounts that starts from the 138 and grows by itself toward the people actually driving the discussion.
- Trends found from the crowd's posts, with no fixed topic list.
- For each live topic, posts from anyone on X who discussed it, ranked by engagement, so Fiber records what people said.
- One daily spend cap that every X call obeys.
- A Developer view of the full X flow with live numbers per step.

## Non-goals

- X's official trending list (phase 2).
- Replies and threads under a post. Top-level posts and quotes only, as today.
- Changing how claims, predictions, moves or stories work downstream.

## Anti-goals (failure even if it works)

- Spend above the daily cap, or a silent overrun.
- Bots, spam and giveaway accounts flooding the crowd or a topic.
- Hundreds of auto-added accounts polluting name matching on articles and streams, or the People list.
- A crowd that grows in one direction and then only sees itself (the same bias, just bigger).

## Approaches considered

- **A. Every crowd member is a full person entity.** One kind of record, every author gets a page right away. Rejected: hundreds of auto-added names would join alias matching across all sources and fill the People list with accounts that never said anything that matters.
- **B. Separate crowd table; accounts promoted to people only when needed (chosen).** Crowd grows cheaply; People stay clean. Cost: one table and a promotion step.
- **C. Have an LLM pick the crowd periodically.** Rejected: that is a person choosing, by proxy, which reintroduces the bias.

## Design

### 1. Crowd (`x_accounts` table, new migration)

One row per X account:

- `handle` (normalized, primary key), `name`, `followers`, `entity_id` (null until promoted; references `entities`)
- `origin`: `seed` (from the 138), `auto` (added by the system), `owner` (added by hand)
- `status`: `active`, `removed` (owner removed it; never re-added automatically), `dormant` (no post in 30 days; read less often)
- `added_at`, `added_reason` (for `auto`: which topic and post brought it in), `newest_at`, `backfilled_to`, `read_at`

`x_cursors` moves onto this table: cursors are per handle, not per entity. Migration copies the 138 from `registry/entities.json` (`meta.follow`) as `origin='seed'`, keeping their cursors and `entity_id`. `pnpm fiber seed` keeps seeding them, so a fresh DB still gets the 138.

**Growth.** Once a day, after topic search (step 3), the authors of the most-liked topic posts are added as `auto`, if they pass the account filter:

- at least 1,000 followers, not flagged `isAutomated`, account older than 90 days, not `removed`;
- at most 20 additions a day, and the crowd stops at **1,000 active accounts** until Dec 29 (`FIBER_X_CROWD_MAX`), or earlier if the budget guard below trips. Each addition is logged with its reason. At the measured rate, 1,000 accounts is roughly 700 posts and $0.11 a day, well inside the reads share. *(Builder-check call: fixed cap plus guard, not a formula.)*

**Against drift.** At most a third of each day's additions may come from any one topic, so one hot topic cannot reshape the crowd.

**Dormant** accounts become active again on their next stored post. **Removed** accounts keep their stored posts, episodes, claims and entity; they are only no longer read, and `fiber seed` does not bring a removed seed back. *(Builder-check calls.)*

**Owner controls:** `fiber x crowd list`, `fiber x crowd add @handle`, `fiber x crowd remove @handle` (sets `removed`, undoable through the existing edits log like `retract_topic`).

### 2. Reading the crowd

The reader reads `x_accounts where status in ('active','dormant')` instead of followed entities. Everything else in `read.ts` stays: 15 handles per query, newest week first, backfill, stalled-batch skip. Changes:

- Dormant accounts are read once a day, not every hour.
- Backfill only runs for seed accounts (auto accounts start at the time they join).
- Posts are stored with the author's handle. `items.author_id` stays for promoted accounts; a new `items.x_handle` column holds the handle for every X post. The migration fills `x_handle` for existing X posts from their URL (`x.com/<handle>/status/<id>`).
- When the cap is reached mid-pass, the existing `capped` behavior holds: cursors only move past posts that were stored, so nothing is skipped silently; the rest is read after UTC midnight.

### 3. Trends to topics

`discoverOnce` reads the crowd's posts from the last 7 days instead of the 138's. Unchanged: the verification rules, retraction, throttle, priceable targets.

Changes needed because the crowd is bigger:

- The author bar `max(2, round(crowd / 60))` would reach about 8 at 500 accounts. Keep the formula, but count only accounts that posted in the window.
- The input cap (about 300k characters) is now smaller than a week of crowd posts. Rank posts by likes (stored at read time) and fill the cap from the top, so the model sees the most-discussed posts first. Say in the log how many posts were left out.

### 4. Topic search: everyone's opinions

New daily pass, after discovery. For each live topic (not retracted, seen in the last 14 days):

- One search across all of X: the topic's phrases joined with OR, `-filter:replies`, `min_faves:20`, last 24 hours, `queryType: 'Top'`, up to 50 posts.
- Posts are stored with their handle. Matching by phrase then tags them to the topic, as discovery already does.
- Topics are searched in order of how recently they were active, and the pass stops when its share of the daily budget is used.
- The like threshold (`FIBER_X_TOPIC_MIN_LIKES`, default 20) and the posts per topic (`FIBER_X_TOPIC_MAX`, default 50) are settings.

Topic-search posts that match none of the topic's phrases are dropped, not stored, so only on-topic posts reach triage. *(Builder-check call.)*

**Who becomes a speaker.** A new promotion step runs after triage and before `buildXEpisodes`: for every triaged-in X post whose `author_id` is null, the account is promoted and the post's `author_id` is set. This covers topic-search strangers and auto crowd members alike; `buildXEpisodes` stays unchanged. Promotion: a person entity is created (`p:x-<handle>`), with `meta.x_handle`, `meta.auto = true`, and **no aliases**, so it never joins name matching on other sources. `x_accounts.entity_id` points at it. The speaker on that post's claims is that entity (`speaker_source = 'author'`), so predictions and hit rates work for them as for anyone. The People list shows auto-promoted people only once they have at least one claim.

### 5. Budget

- One daily cap in dollars, `FIBER_X_DAILY_USD` (default `0.55`), checked before every Apify call across all X passes.
- Cost per run is estimated as `items × FIBER_X_USD_PER_1K / 1000` (default `0.16`) and written to `x_runs.cost_usd`, so it is no longer null.
- Once a day, Fiber reads Apify's monthly usage (`GET /v2/users/me/usage/monthly`) and logs actual against estimated. If actual runs more than 20% above estimated, it logs a warning and the pipeline page shows it; the owner adjusts `FIBER_X_USD_PER_1K`. No self-adjusting rate. *(Builder-check call.)* Old `x_runs` rows get `cost_usd` filled from their item counts by the migration.
- Split of the daily cap (UTC days): the hourly reader may use at most 70% until that day's topic search has run; after it runs, either pass may use what is left. *(Builder-check call.)*
- The crowd stops auto-growing once the last 3 days of crowd reads used 90% or more of their share.
- After Dec 29 the owner sets the cap again (about $1/day on the Apify Starter plan, or keeps $0.55 on free).

The existing post caps (2,000 a day, 28,000 a month) stay as a second guard.

### 6. Developer view: the X pipeline

A new **X** tab on `/pipeline` (Developer), next to Stream, using the same step format (`web/lib/pipelines/`). Steps:

1. Crowd: who is read, how they joined.
2. Read posts: hourly reads of the crowd.
3. Find trends: the daily discovery call.
4. Topics: kept, refused, retracted.
5. Topic search: everyone's posts on each topic.
6. Grow crowd: who was added and why.
7. Opinions to claims: triage, episodes, arguments, promotion to speaker.
8. Predictions and records.

Each step shows what it does, what data it makes (fields checked against migrations by the existing test), and a **live line**: last run time, today's count, today's spend for the X steps, and the last error if any. Monitor's "X via Grok, planned" node becomes the live X node and links to this tab.

## Extra AI load

Topic search adds up to about 50 posts per topic a day to triage (the cheap gate model), on the owner's Claude login, not metered dollars. The existing per-pass limits on triage and arguing stay; no new LLM cap. *(Builder-check call.)*

## Constraints

- The migrations run on both the laptop and prod as usual. Only the laptop reads X until the owner turns X on for prod.
- Apify free plan: 50 posts per run, about $9.50 left until 2027-01-10. The cap must hold even if prod and the laptop both run X: only one place may run X at a time (prod has no token yet).
- The Apify token stays in `.env` only, never in repo, logs or `x_runs`.
- `pnpm test` runs serially; new DB tests follow the same pattern.

## Left to the builder

- Exact migration numbering and how to move `x_cursors` (rename or new columns).
- How stored likes are kept on items (column or a small side table).
- Wording on the pipeline page.
- How dormant accounts are scheduled within the hourly loop.
