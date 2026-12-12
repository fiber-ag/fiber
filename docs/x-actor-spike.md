# X Apify Actor Spike

Evaluated two Apify X/Twitter search actors on 2026-12-12 across a fixed 48-hour UTC window (`2026-12-10T00:00:00Z` to `2026-12-12T00:00:00Z`) using handles from `registry/entities.json` (`meta.follow === true`).

> **Recall caveat:** Recall against live `x.com` is **unverified** because this spike could not log in to `x.com`. The counts below compare the two actors against each other (with `posts_per_day_estimate` from `.superpowers/sdd/2026-12-11-follow-people-x/follow-list-draft.csv` for scale). The owner should verify recall against `x.com` by hand before relying on production completeness.

---

## Decision

**Picked actor:** `kaitoeasyapi/twitter-x-data-tweet-scraper-pay-per-result-cheapest`
(API path ID: `kaitoeasyapi~twitter-x-data-tweet-scraper-pay-per-result-cheapest`)

Why:
1. **`apidojo/tweet-scraper` is unusable on the Free Apify plan** and worse on paid plans for our workload: on the Free account (`plan: FREE`), `apidojo` hard-caps every run to **10 items** (and 5 runs/month per its README). On paid plans it costs **$0.40 / 1,000 tweets** (2.86× more than `kaitoeasyapi`), imposes a documented **50-tweet minimum per query**, and omits `url` on its nested `quote` object.
2. **`kaitoeasyapi` is cheaper, cleaner, and returned a strict superset** of `apidojo`'s output in both the 5-handle and 20-handle runs (`10/10` overlap, `0` `apidojo`-only items). Pricing is **$0.14 / 1,000 tweets** on Free–Silver ($0.10 / 1,000 on Gold+, $0 compute fee; plus a scheduled `$0.00015`/run `apify-actor-start` event effective 2026-12-24 UTC). Every returned item has a uniform 34-key schema with full long-form Note Tweet `text` (>280 chars), explicit `isRetweet`/`isReply`/`isQuote` booleans, and `quoted_tweet.url` already populated.
3. **Important Free-plan cap discovered on `kaitoeasyapi`:** Despite its README marketing "Free-Plan Unlimited", when the Apify account is on the Free plan (`isPaying=0`), `kaitoeasyapi` logs `[PlanAccess] Free plan standard access active (origin=API, max_items=50)` and caps every run at **50 items total** (shared across all `searchTerms` in the run). Steady-state 15-minute polling with `-filter:replies` will rarely exceed 50 items per batch, **but the initial 90-day backfill will silently truncate at 50 items per run unless the account upgrades to a paid Apify plan or slices backfills into smaller time/handle windows.**

---

## Test Sample (20 Followed Handles)

Selected from `registry/entities.json` (`meta.follow === true`), mixing heavy, medium, and light posters (`posts_per_day_estimate` from `follow-list-draft.csv`):

- **Heavy (6):** `elonmusk` (25/d), `cz_binance` (8/d), `NickTimiraos` (6/d), `PeterSchiff` (5/d), `SecScottBessent` (4/d), `saylor` (2/d)
- **Medium (7):** `brian_armstrong` (3/d), `paoloardoino` (3/d), `BillAckman` (3/d), `biancoresearch` (3/d), `VitalikButerin` (2/d), `zachxbt` (2/d), `LynAldenContact` (1/d)
- **Light (7):** `ChrisPeikert` (0.5/d), `michaeljburry` (0.4/d), `TheBlueMatt` (0.4/d), `drakefjustin` (0.3/d), `lopp` (0.2/d), `crmiller1` (0.2/d), `murchandamus` (0.2/d)

**5-handle head-to-head subset:** `elonmusk`, `PeterSchiff`, `NickTimiraos`, `saylor`, `lopp`.

---

## Actor Comparison (Step 3)

### Schema, Pricing, and Capabilities

| Dimension | `apidojo/tweet-scraper` | `kaitoeasyapi/twitter-x-data-tweet-scraper-pay-per-result-cheapest` |
| --- | --- | --- |
| Pricing (Free–Silver) | `$0.0004` / tweet (`$0.40` / 1K) | `$0.00014` / tweet (`$0.14` / 1K); `$0.10` / 1K on Gold+ |
| Per-run start fee | None | `$0` now; `$0.00015` / GB-start effective `2026-12-24` UTC |
| Free-plan API behavior | Hard-capped at **10 items/run** (README: 5 runs/mo) | Runs freely, but hard-capped at **50 items/run** when `isPaying=0` |
| Paid-plan query minimum | README: >= 50 tweets per query | None (README: pagination min ~20 if available, billed only for returned items) |
| 5-handle 48h run items / cost | `10` items / `$0.0040` (`k5cHnDF1kyXjZFK8b`) | `50` items / `$0.0070` (`qdavwUPHBl8sRLhaj`) |
| 20-handle 48h run items / cost | `10` items / `$0.0040` (`YKgmpe5oa0GhlMWts`) | `50` items / `$0.0070` (`i9Vxeo7MNMLMD0XoE`) |
| Retweets flagged? | Yes (`isRetweet: boolean`; excluded by X search unless `include:nativeretweets`) | Yes (`isRetweet: boolean` + `retweeted_tweet: object \| null`; excluded by X search unless `include:nativeretweets`) |
| Replies flagged? | Yes (`isReply: boolean`, `inReplyToId`, `inReplyToUsername`) | Yes (`isReply: boolean`, `inReplyToId`, `inReplyToUsername`) |
| Quote posts flagged? | Yes (`isQuote: boolean`, `quoteId`) | Yes (`isQuote: boolean`) |
| Quoted post field | `quote` (object; **no `url` field**, has `id` + `author.userName` + `text`) | `quoted_tweet` (object \| `null`; **has `url`**, `id`, `author.userName`, `text`) |
| Author handle field | `author.userName` (no `@`, mixed case) | `author.userName` (no `@`, mixed case) |
| Timestamp field | `createdAt` (`"Fri Dec 11 22:30:43 +0000 2026"`) | `createdAt` (`"Fri Dec 11 22:30:43 +0000 2026"`) |
| Text field | `text` / `fullText` | `text` (includes full Note Tweet body > 280 chars; observed up to 2,864 chars) |

### 5-Handle Cross-Actor Comparison (48h Window: `2026-12-10` to `2026-12-12` UTC)

Query for both runs:
`(from:elonmusk OR from:PeterSchiff OR from:NickTimiraos OR from:saylor OR from:lopp) since:2026-12-10_00:00:00_UTC until:2026-12-12_00:00:00_UTC` with `maxItems: 300`, sort `Latest`.

- `apidojo` (`k5cHnDF1kyXjZFK8b`) stopped at **10 items** (`2026-12-11T21:14:22Z .. 2026-12-11T22:30:43Z`) due to the Free-plan cap.
- `kaitoeasyapi` (`qdavwUPHBl8sRLhaj`) stopped at **50 items** (`2026-12-11T12:45:24Z .. 2026-12-11T22:30:43Z`) due to the Free-plan cap.
- Both actors returned **0 native retweets** because X search excludes native retweets by default unless `include:nativeretweets` is in the query (confirmed by Run 6 `hadMOpFN1A3KotpbM`, which returned 27 native retweets in the same window once `include:nativeretweets` was added).
- Recall against `x.com` is **unverified** (owner to check by hand).

| Handle | Est. posts/day (`est 48h`) | `apidojo` total (plain / quote / reply / rt) | `kaitoeasyapi` total (plain / quote / reply / rt) | Both | `apidojo` only | `kaito` only | Kinds missed / notes |
| --- | ---: | --- | --- | ---: | ---: | ---: | --- |
| `elonmusk` | 25 (`50`) | `5` (0 / 1 / 4 / 0) | `21` (0 / 6 / 15 / 0) | `5` | `0` | `16` | `apidojo` missed 16 items due to 10-item cap; both truncated before 2026-12-10 due to Free-plan caps; retweets excluded by default |
| `NickTimiraos` | 6 (`12`) | `4` (0 / 1 / 3 / 0) | `12` (4 / 1 / 7 / 0) | `4` | `0` | `8` | `apidojo` missed all 4 plain posts and 4 replies; `kaito` included 1 self-reply (`inReplyToUsername === "NickTimiraos"`) |
| `PeterSchiff` | 5 (`10`) | `1` (1 / 0 / 0 / 0) | `5` (4 / 0 / 1 / 0) | `1` | `0` | `4` | `apidojo` missed 3 plain posts and 1 reply |
| `saylor` | 2 (`4`) | `0` (0 / 0 / 0 / 0) | `2` (1 / 0 / 1 / 0) | `0` | `0` | `2` | `apidojo` missed `saylor` completely (his posts were older than the 10-item cutoff) |
| `lopp` | 0.2 (`0.4`) | `0` (0 / 0 / 0 / 0) | `10` (2 / 0 / 8 / 0) | `0` | `0` | `10` | `apidojo` missed `lopp` completely; `lopp` was unusually active on Dec 11 (mostly replies) |
| **Total** | **38.2 (`76.4`)** | **`10` (1 / 2 / 7 / 0)** | **`50` (11 / 7 / 32 / 0)** | **`10`** | **`0`** | **`40`** | **100% of `apidojo` items were returned by `kaitoeasyapi`; 64% of `kaito` items were replies** |

In the 20-handle comparison (`03-apidojo-20h` vs `04-kaito-20h`), the same pattern held: `10/10` `apidojo` items appeared in `kaitoeasyapi`, `0` `apidojo`-only, `40` `kaito`-only. Adding `-filter:replies` in `05-kaito-20h-noreplies` eliminated all replies cleanly (`24` plain posts, `26` quote posts, `0` replies, `0` retweets) and extended coverage across 15 of the 20 handles back to `2026-12-10T23:56:10Z` within the same 50-item budget.

---

## Exact Input Shape & API Usage (`kaitoeasyapi`)

- **Actor ID:** `kaitoeasyapi~twitter-x-data-tweet-scraper-pay-per-result-cheapest`
- **Auth:** HTTP header `Authorization: Bearer <APIFY_TOKEN>` (do not pass `?token=` in the URL).
- **Recommended endpoint (when `cost_usd` is needed for `x_runs`):**
  1. `POST https://api.apify.com/v2/acts/kaitoeasyapi~twitter-x-data-tweet-scraper-pay-per-result-cheapest/runs?waitForFinish=120`
  2. If `data.status` is still `READY` or `RUNNING`, poll `GET https://api.apify.com/v2/actor-runs/{runId}` until terminal.
  3. Fetch items: `GET https://api.apify.com/v2/datasets/{data.defaultDatasetId}/items?clean=true`.
  4. Cost: `data.usageTotalUsd` (note: Apify settles `usageTotalUsd` asynchronously a few seconds after `SUCCEEDED`; reading the run immediately can return `0` before settlement).
  - Note: `POST .../run-sync-get-dataset-items` works (tested in Run 7, HTTP 201, returns the JSON array directly), **but omits run ID and cost headers**, so `cost_usd` would be `null`.

### Input JSON

```json
{
  "searchTerms": [
    "(from:handle1 OR from:handle2 OR from:handle3) -filter:replies since:2026-12-10_00:00:00_UTC"
  ],
  "queryType": "Latest",
  "maxItems": 300
}
```

Input notes:
- `searchTerms`: array of X advanced search query strings. Pass **one** `searchTerms` entry per batched run (multiple entries share the same per-run item cap on the Free plan, confirmed in Run 9).
- `queryType`: `"Latest"` (chronological, newest first).
- `maxItems`: required integer (`>= 1`, default `200`). Caps items returned and billed (actor notes pagination may occasionally exceed `maxItems` by part of one page).
- **Time window precision:** `since:YYYY-MM-DD_HH:MM:SS_UTC` (and optional `until:YYYY-MM-DD_HH:MM:SS_UTC`) enforces exact second-level UTC filtering (verified in Run 7: a 2-hour query `since:2026-12-11_18:00:00_UTC until:2026-12-11_20:00:00_UTC` returned 13 items strictly inside `18:05:05Z .. 19:42:43Z`). This supports 15-minute incremental cursors without re-fetching full days.
- **Reply & retweet filtering at query time:**
  - Native retweets are already excluded by X search by default (only included if `include:nativeretweets` is added).
  - Including `-filter:replies` avoids paying for and burning `FIBER_X_DAILY_MAX` on replies (which were 64–68% of unfiltered results). Note that `-filter:replies` also drops self-reply thread continuations, which matches Fiber's global constraint ("Retweets and replies produce nothing in this plan"). `src/x/posts.ts` should still classify and drop `isRetweet` and `isReply` defensively.

---

## Maximum Handles Per Query

Tested `from:h1 OR from:h2 ...` query scaling on `kaitoeasyapi`:

| Handles in query | Query length | Result | Evidence |
| --- | ---: | --- | --- |
| **5** (`02-kaito-5h`) | 144 chars | **Worked** | All 5 handles returned items. |
| **20** (`04-kaito-20h`, `05-kaito-20h-noreplies`) | 460–476 chars | **Worked** | Placed heavy posters at the tail (#18 `NickTimiraos`, #19 `PeterSchiff`, #20 `elonmusk`); all three returned posts (`5`, `4`, `12` in `05-kaito-20h-noreplies`), with 15 of 20 handles matched overall. |
| **25** (`08-kaito-25h`) | 562 chars | **Silently dropped tail handles** | No error returned; `-filter:replies`, `since:`, and `until:` still applied. Handles #1–#21 matched (including #20 `tedcruz` = 7, #21 `APompliano` = 7), while #22 `balajis`, #23 `PeterSchiff`, #24 `NickTimiraos`, and #25 `elonmusk` all silently returned **0** items despite having 21 combined non-reply posts in the same window. |

**Why:** X search silently ignores `OR` clauses beyond ~21 `from:` operators (and also has a ~512-character practical query budget). Across the 138 followed handles in `registry/entities.json` (max handle length 15 chars, mean 10.1 chars), 20 worst-case 15-character handles with `-filter:replies` + `since:` + `until:` reach **543 characters**, whereas **15 handles** peak at **431 characters**.

**Recommended batch limit for `src/x/read.ts`:** **15 handles per query** (or at most **20 handles** with a hard `<= 500` character query-length guard). At 15 handles per query, 138 followed people take 10 batches.

---

## Raw Output Field Map (`kaitoeasyapi`)

Verified across 162 unique items (every item contained the same 34 top-level keys, 0 missing required fields, 0 unparseable timestamps):

| Fiber concept | Exact JSON field | Type / Format | Notes |
| --- | --- | --- | --- |
| Post ID | `id` | `string` | Snowflake ID, e.g. `"2131502816380502387"` |
| Post URL | `url` | `string` | Canonical `https://x.com/<handle>/status/<id>` (`twitterUrl` has `twitter.com`) |
| Post text | `text` | `string` | Full body including Note Tweets (>280 chars; up to 2,864 chars seen). Does **not** contain quoted post text or a trailing `t.co` quote link. May contain HTML entities (`&amp;`, `&lt;`, `&gt;`). |
| Created time | `createdAt` | `string` | RFC-2822 UTC string, e.g. `"Fri Dec 11 22:30:43 +0000 2026"`; parses cleanly with `new Date(item.createdAt)`. |
| Author handle | `author.userName` | `string` | Mixed case, no leading `@` (e.g. `"NickTimiraos"`). Normalize with `normHandle`. |
| Retweet flag | `isRetweet` | `boolean` | `true` on all 27 native retweets observed; `text` starts with `RT @...`. |
| Retweeted payload | `retweeted_tweet` | `object \| null` | Non-null on all 27 retweets, `null` otherwise. |
| Reply flag | `isReply` | `boolean` | `true` on replies (including self-replies where `inReplyToUsername === author.userName`). Related fields: `inReplyToId`, `inReplyToUserId`, `inReplyToUsername`. |
| Quote flag | `isQuote` | `boolean` | `true` on all 34 quote posts observed. |
| Quoted post object | `quoted_tweet` | `object \| null` | Non-null on all 34 quote posts; contains `quoted_tweet.url` (`https://x.com/.../status/...`), `quoted_tweet.id`, `quoted_tweet.author.userName`, and `quoted_tweet.text`. |

**Classification precedence (important edge case):** A post can be **both** a reply and a quote (`isReply: true` and `isQuote: true`, observed in `04-kaito-20h` item `2131477573393879054`). `src/x/posts.ts` must classify in this order so replies are never stored:
1. `isRetweet || retweeted_tweet != null` → `'retweet'`
2. `isReply` → `'reply'`
3. `isQuote || quoted_tweet != null` → `'quote'` (`quoted_url = quoted_tweet?.url ?? null`)
4. Otherwise → `'post'`

---

## Runs & Total Spend

Total billed across all 9 spike runs: **`$0.05182`** (well under the `$2.00` cap).

| # | Run ID | Actor | Query / Purpose | Items | Finalized `usageTotalUsd` |
| --- | --- | --- | --- | ---: | ---: |
| 1 | `k5cHnDF1kyXjZFK8b` | `apidojo` | 5 handles, 48h, `Latest`, `maxItems: 300` (Free cap hit at 10) | 10 | `$0.00400` |
| 2 | `qdavwUPHBl8sRLhaj` | `kaitoeasyapi` | 5 handles, 48h, `Latest`, `maxItems: 300` (Free cap hit at 50) | 50 | `$0.00700` |
| 3 | `YKgmpe5oa0GhlMWts` | `apidojo` | 20 handles, 48h, `Latest`, `maxItems: 300` (Free cap hit at 10) | 10 | `$0.00400` |
| 4 | `i9Vxeo7MNMLMD0XoE` | `kaitoeasyapi` | 20 handles, 48h, `Latest`, `maxItems: 300` (Free cap hit at 50) | 50 | `$0.00700` |
| 5 | `ldaeoSfvAyOp1rImG` | `kaitoeasyapi` | 20 handles, 48h, `-filter:replies`, `maxItems: 300` | 50 | `$0.00700` |
| 6 | `hadMOpFN1A3KotpbM` | `kaitoeasyapi` | 5 handles, 48h, `include:nativeretweets`, `maxItems: 50` (fixture source) | 50 | `$0.00700` |
| 7 | `yERcve19p3tDBNMRY` | `kaitoeasyapi` | 5 handles, 2h sub-day window via `run-sync-get-dataset-items`, `maxItems: 25` | 13 | `$0.00182` |
| 8 | `vhwfAh165hnzqnT3O` | `kaitoeasyapi` | 25 handles (562 chars), 48h, `-filter:replies`, `maxItems: 50` (tail #22–#25 dropped) | 50 | `$0.00700` |
| 9 | `LgRO5888CU8vp0q3u` | `kaitoeasyapi` | 2 `searchTerms` in one run, `maxItems: 50` (confirmed 50 cap is per-run) | 50 | `$0.00700` |
| | | | **Total** | **333** | **`$0.05182`** |

---

## Test Fixture

Saved `test/fixtures/x/apify-posts.json`: the first **32 untouched raw items** from `kaitoeasyapi` run `hadMOpFN1A3KotpbM` (`06-kaito-5h-rt`), stripped of nothing.

Composition:
- **3 plain posts** (including a 1,185-character long-form post by `PeterSchiff` and two Fed posts by `NickTimiraos`)
- **2 quote posts** (`NickTimiraos` quoting `@FedResearch` on core PCE inflation, and `elonmusk` quoting `@XFreeze`; both have non-null `quoted_tweet.url` and zero 20-character text overlap between `text` and `quoted_tweet.text`)
- **12 replies** (including a self-reply thread continuation by `NickTimiraos`)
- **15 native retweets** (spanning `elonmusk`, `lopp`, `PeterSchiff`, `saylor`, all with `isRetweet: true` and populated `retweeted_tweet`)
