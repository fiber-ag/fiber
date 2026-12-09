# YouTube Video Claims Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn @solana YouTube videos into reviewed, typed claims, give video predictions and facts a truth verdict, and show a speaker hit rate and an open-predictions list.

**Architecture:** A `videos` queue table is filled by yt-dlp. Each fetched video's captions become a `stream_sessions` row plus `stream_segments`. The existing stream path then builds an episode, spans, noise labels and windows. A video-only arguments prompt version (`video-v1`) files claims with a `kind`. The review agent is extended to window calls and gets `speaker` and `kind` criteria. A new `verdicts` loop settles price predictions in code and other predictions and facts with a tool-using agent whose cited quote is re-checked by code. SQL views feed the web pages.

**Tech Stack:** Node 26 with native TypeScript, `pg`, Postgres 16 with `pg_trgm`, `node:test`, yt-dlp (the binary in `speech/.venv/bin/yt-dlp` or on PATH), the Claude CLI or HTTP transport in `src/llm.ts`, CoinGecko through `cachedMarketData`, Next.js in `web/`.

**Spec:** `docs/superpowers/specs/2026-12-09-youtube-video-claims-design.md`

## Global Constraints

- Quotes are checked verbatim with `isGrounded` (`src/extract.ts:27`). Nothing repairs a model answer. A broken part is dropped with a reason (`src/pipeline/merge.ts` pattern).
- No number is written by the AI. Price verdicts come from code over CoinGecko data.
- A true or false verdict from the agent needs `evidence_url` and `evidence_quote`, and the quote must be found in the fetched page. Otherwise the stored verdict is `unresolved`.
- Fetch pacing is a random 10 to 20 s between videos. A bot check or HTTP 429 sets the video to `blocked` and stops the run. Other errors set `error` and give up after 3 attempts.
- Cookies come from the file at `FIBER_YT_COOKIES` (Netscape `cookies.txt`). Never pass `--cookies-from-browser`. Never commit the file.
- Hit rates cover video claims only. Article and live-stream claims get no `kind`, no verdicts and no hit rate.
- A hit rate shows a percentage only from 5 settled predictions. Below that, only counts.
- Video claims get no `claim_moves`.
- The live-stream path keeps prompt `stream-v4` and its behavior.
- Migrations are numbered after `029_claim_stance_entity.sql`.
- Tests run with `pnpm test` against `TEST_DATABASE_URL` (default `postgres://localhost:5432/fiber_test`), using `withSchema` from `test/schema.ts`.

## Review Focus

1. **A title naming two people or a panel** ("Panel: X, Y and Z", "A & B"). Expected: no title speaker, so no claim from it counts toward anyone's hit rate. Test in Task 2 (`titleSpeaker` returns null).
2. **A video with only auto-captions without punctuation, or no English track at all.** Expected: auto-captions still give segments. No track gives `no_captions`, not `error`. Test in Task 2 (cue merging) and Task 3 (`no_captions`).
3. **A host introducing the talk, or an audience question.** Expected: a claim the model attributes to the title speaker but from someone else's words still passes merge, so the review `speaker` criterion is what catches it. Pin it with a review-v3 prompt example in Task 5.
4. **A price prediction whose asset has no `coingecko_id`, or whose threshold `value` is null.** Expected: `unresolved`, never false. Test in Task 6.
5. **Re-running any command after a crash or a second time.** Expected: no duplicate sessions, segments, verdicts or episodes. Tests in Task 3 (fetch twice) and Task 6 (verdicts twice).

---

## File Structure

| File | Responsibility |
|---|---|
| `db/migrations/030_videos.sql` | `videos`, `claim_verdicts`, `claims.kind`, `claims.draft_key`, view `video_claims` |
| `db/migrations/031_claim_reviews.sql` | view `claim_reviews` (latest review verdict per claim) |
| `db/migrations/032_hit_rates.sql` | views `video_predictions`, `speaker_hit_rates` |
| `src/videos/captions.ts` | pure: json3 caption cues into segments, and title parsing |
| `src/videos/fetch.ts` | yt-dlp runner, `listVideos`, `fetchVideos` |
| `src/verdicts/price.ts` | pure: settle a price prediction from price points |
| `src/verdicts/run.ts` | due-claim selection, price path, verdict agent, `verdictsOnce` |
| `prompts/arguments/video-v1.md` | video arguments prompt |
| `prompts/review/v3.md` | review with `speaker` and `kind` criteria |
| `prompts/verdict/v1.md` | truth-verdict agent prompt |
| `web/lib/predictions.ts` | queries over the hit-rate views |
| `web/app/predictions/page.tsx` | open predictions page |
| modified | `src/pipeline/{arguments,merge,run,review,episodes,evals}.ts`, `src/moves.ts`, `src/llm.ts`, `src/cli.ts`, `web/app/people/[id]/page.tsx` |

---

### Task 1: Schema for videos, claim kinds and verdicts

**Files:**
- Create: `db/migrations/030_videos.sql`
- Modify: `src/pipeline/merge.ts` (`insertClaim`, `ReadyClaim`)
- Test: `test/videos-schema.test.ts`

**Interfaces:**
- Produces: table `videos` exactly as in the spec plus `speaker_id text references entities` (the title speaker resolved at fetch time). Table `claim_verdicts` exactly as in the spec. Columns `claims.kind text check (kind in ('prediction','fact','opinion'))` with `check (kind is null or ((kind = 'prediction') = (prediction is not null)))`, and `claims.draft_key text`.
- Produces: view `video_claims(claim_id bigint, video_id text, episode_id bigint)`. A claim is a video claim when its `call_id` is an `arguments` call with `subject_kind = 'window'` whose episode (`split_part(subject_id, ':', 1)`) has `stream_session_id = videos.session_id::text`.
- Produces: `ReadyClaim` gains `kind: 'prediction' | 'fact' | 'opinion' | null`. `insertClaim` writes `kind` and `draft_key = c.key`. Each `evidenced_by` edge's `meta` gains `speaker_id` (the evidence's `entity_id`) and `speaker_source: 'title' | 'transcript' | null`. Task 4 fills `speaker_source`. Until then it is null.

- [ ] **Step 1: Write the failing test** `video claims view finds window claims of fetched videos only`. Seed a source, a `stream_sessions` row, a `videos` row with that `session_id`, an episode with that `stream_session_id`, an `llm_calls` row (`step 'arguments'`, `subject_kind 'window'`, `subject_id '<episode>:0'`), and a claim on it. Add a second claim on a non-video window. Assert `select claim_id from video_claims` equals `[<first claim id>]`. In the same file, add `claims.kind must match prediction`: inserting `kind = 'prediction'` with a null `prediction` rejects with a check violation.
- [ ] **Step 2: Run** `node --test test/videos-schema.test.ts`. Expected: FAIL, `relation "videos" does not exist`.
- [ ] **Step 3: Write `030_videos.sql`** and extend `insertClaim` and `ReadyClaim`. `mergeArguments` passes `kind: c.kind ?? null` through (`ClaimDraft.kind` is added in Task 4. Until then, read it as `(c as { kind?: ... }).kind ?? null`).
- [ ] **Step 4: Add `merge writes draft_key and kind`** to `test/merge.test.ts`. Insert a ReadyClaim with key `c1` and kind `opinion`, then assert the row's `draft_key = 'c1'` and `kind = 'opinion'`. Run `pnpm test`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(db): add videos queue, claim kinds and claim verdicts`.

### Task 2: Caption and title parsing

**Files:**
- Create: `src/videos/captions.ts`
- Test: `test/captions.test.ts`, fixture `test/fixtures/captions/auto.json3` (a trimmed real auto-caption file, 30 to 60 events)

**Interfaces:**
- Produces: `type CaptionSeg = { t0: number; t1: number; text: string }` with seconds as floats.
- Produces: `captionSegments(json3: unknown): CaptionSeg[]`. It reads `events[].tStartMs`, `dDurationMs` and `segs[].{utf8, tOffsetMs}`, skips events without `segs` and whitespace-only `utf8` (`"\n"` append events), and joins words into segments. A segment closes at sentence-ending punctuation (`.`, `?`, `!`), at a gap of 0.8 s or more between words, or when it would pass 40 words. Text is whitespace-collapsed and trimmed. `[Music]`-style bracket tokens are dropped.
- Produces: `titleSpeaker(title: string): { name: string; org: string | null } | null`. It matches `<talk> - <Name> (<Org>)` and `<talk> - <Name>`. It returns null when the name part contains `,`, `&`, ` and `, ` x `, `|` or `Panel`, or has fewer than 2 words.

- [ ] **Step 1: Write failing tests.**

```ts
test('titleSpeaker reads single-speaker titles and refuses panels', () => {
  assert.deepEqual(titleSpeaker('Superintelligence Has a Liquidity Problem - Greg Osuri (Akash)'), { name: 'Greg Osuri', org: 'Akash' });
  assert.deepEqual(titleSpeaker('Agentic Finance - Ash Nouruzi (Coinbase)'), { name: 'Ash Nouruzi', org: 'Coinbase' });
  assert.equal(titleSpeaker('Breakpoint 2023: Solana Communities Panel'), null);
  assert.equal(titleSpeaker('Making Trading As Easy As Coding - Foobar (Circuit)'), null);
  assert.equal(titleSpeaker('DeFi Futures - Alice Smith & Bob Jones (Acme)'), null);
  assert.equal(titleSpeaker('Webinar: Solana Is Going Post-Quantum'), null);
});
test('captionSegments merges word cues at pauses and sentence ends', () => {
  const ev = (t: number, words: [string, number][]) => ({ tStartMs: t, dDurationMs: 3000, segs: words.map(([utf8, tOffsetMs]) => ({ utf8, tOffsetMs })) });
  const json = { events: [ev(0, [['we', 0], [' ship', 300], [' firedancer.', 600]]), { tStartMs: 900, segs: [{ utf8: '\n' }] }, ev(1000, [['next', 0], [' year', 200]]), ev(3000, [['[Music]', 0]]), ev(4000, [['bye', 0]])] };
  assert.deepEqual(captionSegments(json), [
    { t0: 0, t1: 0.6, text: 'we ship firedancer.' },
    { t0: 1, t1: 1.2, text: 'next year' },
    { t0: 4, t1: 4, text: 'bye' },
  ]);
});
```

Add `captionSegments on the real fixture yields ordered, non-empty segments`. It asserts that `t0` never decreases, that every `text` is non-empty, and that no segment passes 40 words.

- [ ] **Step 2: Run** `node --test test/captions.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement both functions** in `src/videos/captions.ts`. A segment's `t1` is the start of its last word. A cue's duration is not used, because the next cue overlaps it in auto-captions.
- [ ] **Step 4: Run** `node --test test/captions.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(videos): parse YouTube caption cues and speaker titles`.

### Task 3: Listing and fetching videos

**Files:**
- Create: `src/videos/fetch.ts`
- Modify: `src/cli.ts` (case `videos`), `src/pipeline/episodes.ts` (`buildArticleEpisodes` query), `.gitignore` (`*cookies*.txt`)
- Test: `test/videos-fetch.test.ts`

**Interfaces:**
- Consumes: `captionSegments` and `titleSpeaker` (Task 2), and `speakerEntity(db, name, session, evidence)` from `src/pipeline/speaker.ts:147`.
- Produces: `type YtDlp = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string; dir: string }>`. The default spawns `process.env.FIBER_YTDLP ?? 'yt-dlp'` in a fresh temp dir, which it returns as `dir`. It always adds `--cookies $FIBER_YT_COOKIES` when the variable is set.
- Produces: `listVideos(db: Db, sourceId: string, channelUrl: string, ytdlp?: YtDlp): Promise<{ listed: number; added: number }>`. It runs `--flat-playlist --print '%(id)s|%(duration)s|%(title)s'` over `<channelUrl>/videos` and `<channelUrl>/streams`. Rows from `/streams` get `live_replay = true`. The insert is `on conflict (video_id) do nothing`.
- Produces: `fetchVideos(db: Db, opts: { limit: number; match?: RegExp; ids?: string[]; ytdlp?: YtDlp; sleep?: (ms: number) => Promise<void>; random?: () => number }): Promise<{ fetched: number; noCaptions: number; errors: number; blocked: string | null }>`. It takes `pending` rows (or `error` rows with `attempts < 3`) that match `match` on the title or are in `ids`, in listing order. For each one it runs yt-dlp with `--skip-download --write-info-json --write-subs --write-auto-subs --sub-langs en,en-orig,en-US --sub-format json3 -o '%(id)s' <watch url>`. It reads `<id>.info.json` (for `timestamp`, else `upload_date`) and the manual `.en*.json3` file in preference to the auto one. Then, in one transaction, it inserts the `stream_sessions` row (`status 'stopped'`, `started_at` set to the publish time, `asr_model` set to `youtube-captions:manual` or `youtube-captions:auto`) and the segments (`seq` 1..n, `speaker` null). It then resolves `titleSpeaker` through `speakerEntity(db, name, sessionId, title)` into `videos.speaker_id` and sets `fetched` with `session_id` and `published_at`. It sleeps `10000 + random() * 10000` ms between videos.
- Blocked detection: stderr matching `/HTTP Error 429|Sign in to confirm/` sets that row to `blocked` and returns `blocked: <message>` at once. No caption file sets `no_captions`.
- CLI: `pnpm fiber videos list [--source solana-foundation-yt] [--url https://www.youtube.com/@solana]` and `pnpm fiber videos fetch --limit N [--match <regex>] [--ids a,b,c]`. Both default to the Solana values. The command prints the summary, and on `blocked` it exits with code 2 and a line telling the operator to refresh the cookies file.
- `buildArticleEpisodes` skips items whose source has any row in `videos`, so RSS items from `solana-foundation-yt` stop producing article episodes.

- [ ] **Step 1: Write failing tests** with a stub `YtDlp` that writes fixture files into its `dir`:
  - `fetchVideos stores one session per video and is idempotent`. Use the Task 2 fixture as `abc.en.json3` and an info JSON with `timestamp: 1700000000` and title `Talk - Greg Osuri (Akash)`. Assert `{ fetched: 1, noCaptions: 0, errors: 0, blocked: null }`. Assert the session row has `started_at = 2023-11-14T22:13:20Z` and `asr_model = 'youtube-captions:manual'`, the segment count equals `captionSegments(fixture).length`, `videos.speaker_id = 'p:greg-osuri'`, and that a second run returns `fetched: 0` with no new sessions.
  - `fetchVideos stops at a bot check`. The stub returns `code 1` with stderr `Sign in to confirm you're not a bot`. Seed two pending videos. Assert one row is `blocked`, the other stays `pending`, and `blocked` matches `/Sign in/`.
  - `fetchVideos marks videos without English captions`. The stub writes only the info JSON. Assert `no_captions`.
  - `pacing sleeps 10 to 20 s between videos`. With `random: () => 0.5`, the recorded sleep calls equal `[15000]` for two videos.
  - `listVideos upserts both tabs`. The stub prints two lines per tab. Assert `{ listed: 4, added: 4 }`, then `{ listed: 4, added: 0 }` on a rerun, and that the `/streams` rows have `live_replay = true`.
  - Add a test to `test/episodes.test.ts`: `article episodes skip sources that have videos`.
- [ ] **Step 2: Run** `node --test test/videos-fetch.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `src/videos/fetch.ts`, the CLI case, the `buildArticleEpisodes` filter and the `.gitignore` line.
- [ ] **Step 4: Run** `pnpm test`. Expected: all PASS.
- [ ] **Step 5: Smoke-test against YouTube.** With `FIBER_YT_COOKIES` set, run `pnpm fiber videos list`. Expected: about 2,029 listed. Skip this step if the cookies file is not ready yet, and say so in the task report.
- [ ] **Step 6: Commit** `feat(videos): list and fetch channel captions into stream sessions`.

### Task 4: Video windows argued with the video prompt

**Files:**
- Create: `prompts/arguments/video-v1.md` (copy of `stream-v4.md` with the four changes listed in the spec under Extraction)
- Modify: `src/pipeline/arguments.ts`, `src/pipeline/merge.ts`, `src/pipeline/run.ts`, `src/moves.ts`
- Test: `test/arguments.test.ts`, `test/merge.test.ts`, `test/pipeline.test.ts`, `test/moves-job.test.ts`

**Interfaces:**
- Consumes: `videos.speaker_id`, `video_claims` (Task 1).
- Produces: `export const VIDEO_PROMPT = 'video-v1'` in `arguments.ts`. `ClaimDraft.kind?: 'prediction' | 'fact' | 'opinion'`. `argumentsSchema(input, opts)` adds `kind` to `required` and to the properties (enum of the three) when `opts.withKind` is true. `argumentsAgent` passes `withKind: version.startsWith('video-')`.
- Produces: `EpisodeInput.episode.title_speaker?: { id: string; name: string } | null`. `argumentsMessage` renders the line `Likely speaker (from title): <name> [<id>]` right after `Title:` when it is set, and leaves it out otherwise, so the stream and article messages don't change.
- Produces: `loadWindowInput` sets `title_speaker` from `videos.speaker_id` joined through the session, and adds that person to `candidates`.
- Produces: `pendingWindows(db, limit, scope: 'live' | 'video' = 'live')`. `'live'` keeps today's query and `STREAM_PROMPT`, plus `e.stream_session_id not in (select session_id::text from videos where session_id is not null)`. `'video'` uses `VIDEO_PROMPT` and only video sessions. `pipelineOnce` runs both scopes, each with its own agent. `reextractOnce` chooses `VIDEO_PROMPT` for windows of video episodes.
- Produces: in `mergeArguments`, video drafts drop a claim with `claim <key>: kind <k> does not match prediction` when `(kind === 'prediction') !== (prediction !== null)`. Each evidence gets `speaker_source`: `'title'` when `speaker.entity_id === input.episode.title_speaker?.id`, `'transcript'` when it equals the span's `person_id`, else null.
- Produces: `src/moves.ts` `loadClaims` adds `and not exists (select 1 from video_claims v where v.claim_id = c.id)`.

- [ ] **Step 1: Write failing tests.**
  - `test/arguments.test.ts`, `video schema requires kind, stream schema does not`. Assert that `kind` is in `required` for `argumentsSchema(input, { withKind: true })` and is absent without it.
  - `test/arguments.test.ts`, `argumentsMessage shows the title speaker only when set`. With a title speaker, the message contains `Likely speaker (from title): Greg Osuri [p:greg-osuri]`. Without one, the message is identical to today's for the same input.
  - `test/merge.test.ts`, `kind must agree with prediction`. A `kind: 'prediction'` draft with `prediction: null` is dropped with reason `claim c1: kind prediction does not match prediction`. A `kind: 'opinion'` draft without a prediction is kept.
  - `test/merge.test.ts`, `evidence records where its speaker came from`. With `title_speaker.id = 'p:greg-osuri'`, a primary evidence by `p:greg-osuri` gets `speaker_source: 'title'`, and by another candidate gets `null`.
  - `test/pipeline.test.ts`, `video windows use video-v1 and live windows keep stream-v4`. Seed one video session and one live session, both final and with conversation-labelled spans. Run `pipelineOnce` with a stub `run` that records each call's `prompt_version`. Assert the set equals `{ 'video-v1', 'stream-v4' }`, one call each.
  - `test/moves-job.test.ts`, `video claims get no moves`.
- [ ] **Step 2: Run** `pnpm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the changes listed above, and write `video-v1.md`. It differs from `stream-v4.md` in four ways:
  - It files opinions as `kind = opinion`.
  - It sets `kind` on every claim. A fact is a checkable statement about the present or past.
  - It says the speaker named on the `Likely speaker` line gave the talk, but turns from a host or the audience are not theirs.
  - It says the transcript is auto-captions without voices, so names may be misspelled and quotes must be copied exactly as written.
- [ ] **Step 4: Run** `pnpm test`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(pipeline): argue video windows with a typed-claim prompt`.

### Task 5: Review video claims and link reviews to claims

**Files:**
- Create: `prompts/review/v3.md`, `db/migrations/031_claim_reviews.sql`
- Modify: `src/pipeline/review.ts`, `src/cli.ts` (`review --windows`)
- Test: `test/review.test.ts`

**Interfaces:**
- Produces: `CRITERIA` becomes `['grounded','faithful','entities','target','no_outlet','prediction','speaker','kind']`. `criteriaFor('v1')` drops `prediction`, `speaker` and `kind`. `criteriaFor('v2')` drops `speaker` and `kind`. `REVIEW_PROMPT` stays `'v2'`, and `VIDEO_REVIEW_PROMPT = 'v3'` is new. `passes()` is unchanged, since a criterion that wasn't scored doesn't fail.
- Produces: `reviewOnce(db, { subjects?: 'episode' | 'window', ... })`. With `'window'`, it selects `arguments` calls with `subject_kind = 'window'` on video episodes, loads the input with `loadWindowInput(db, episodeId, bucket)`, and defaults to version `v3`. CLI: `pnpm fiber review --windows [--limit N]`.
- Produces: view `claim_reviews(claim_id bigint, review_version text, verdict jsonb, passed boolean)`. For each claim it takes the newest `review` call (`subject_kind = 'call'`, `subject_id = claims.call_id::text`, `error is null`, ordered by `prompt_version desc, id desc`), picks the element of `output->'reviews'` whose `key = claims.draft_key`, and sets `passed = not exists (select 1 from jsonb_each(verdict) where value = 'false'::jsonb)`.
- `v3.md` is `v2.md` plus two criteria. `speaker`: true when the named speaker is the one who says the quoted words. The title speaker counts only for the talk itself, not for host introductions, moderators or audience questions. Primary attribution with the wrong voice is false. `kind`: true when prediction, fact or opinion matches the definitions in `video-v1`. Include one example of a host introduction that is wrongly attributed to the title speaker, marked `speaker: false` (Review Focus 3).

- [ ] **Step 1: Write failing tests.**
  - `criteriaFor gates new criteria by version`. Assert `criteriaFor('v2')` does not include `speaker`, and `criteriaFor('v3')` includes both `speaker` and `kind`.
  - `claim_reviews picks the newest review and the claim's own key`. Seed a claim with `draft_key 'c2'` and two review calls on its call, `v2` all true and `v3` with `c2.speaker = false`. Assert `passed = false` and `review_version = 'v3'`.
  - `reviewOnce reviews video window calls`. With a stub run that returns verdicts for the window's keys, assert `reviewed = 1` and that a review `llm_calls` row exists with `subject_kind 'call'` and version `v3`.
- [ ] **Step 2: Run** `node --test test/review.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the CRITERIA change, `v3.md`, the migration and the `reviewOnce` option.
- [ ] **Step 4: Run** `pnpm test`. Expected: all PASS. The existing review and eval tests must pass unchanged.
- [ ] **Step 5: Commit** `feat(review): review video windows for speaker and kind`.

### Task 6: Truth verdicts

**Files:**
- Create: `src/verdicts/price.ts`, `src/verdicts/run.ts`, `prompts/verdict/v1.md`
- Modify: `src/llm.ts` (built-in web search option), `src/cli.ts` (case `verdicts`)
- Test: `test/verdict-price.test.ts`, `test/verdicts.test.ts`

**Interfaces:**
- Consumes: `claim_reviews` (Task 5), `video_claims` (Task 1), `cachedMarketData` and `parseCoinPrices` (`src/move-prices.ts:21`), `isGrounded`, and the `fetch_article_text`, `wikipedia_summary`, `wikidata_search`, `wikidata_get_entity` and `sec_fetch_filing` tools.
- Produces: `settlePrice(points: Point[], saidAt: number, targetTime: number, t: Threshold): { verdict: 'true' | 'false' | 'unresolved'; reason: string }`. The algorithm is below.

```
base = the price of the point nearest saidAt within 1 day, else unresolved "no price at said_at"
t.value null → unresolved "no threshold value"
bar = usd: value · pct: base*(1 ± value/100) · x: up base*value, down base/value · unit null: treat as usd
hit = some point with saidAt ≤ at ≤ targetTime and (up: price ≥ bar, down: price ≤ bar) → true
no point within 2 days before targetTime → unresolved "no price near target_time"
else → false
```

  `// ponytail: market_chart/range gives daily samples for ranges over 90 days, not intraday highs; switch to /coins/{id}/ohlc/range if a near-miss matters.`
- Produces: `dueClaims(db, limit): Promise<DueClaim[]>`. It selects video claims (`video_claims`) with no `claim_verdicts` row, where `claim_reviews.passed` is true, `status <> 'retracted'`, and the claim has a primary `voices` edge whose evidence `speaker_source` is not null. Of those, it takes predictions with `target_time < now()` and facts (any time). Opinions and predictions with a null `target_time` are never selected.
- Produces: `verdictsOnce(db, { limit = 20, run, fetch }): Promise<{ checked: number; byVerdict: Record<string, number>; errors: number; cost_usd: number }>`. A price prediction on an asset with `meta->>'coingecko_id'` goes through `settlePrice` and is written with `method 'price'` and no LLM call. Any other price prediction gets `unresolved` with reason `no coingecko id`. Event predictions and facts go to the agent.
- Verdict agent `verdictAgent()` with `id: 'verdict'`. Its output is `{ verdict: 'true'|'false'|'unresolved'; evidence_url: string|null; evidence_quote: string|null; reason: string }`. Its message includes the statement, quote, speaker, `said_at`, kind, `resolves_if` and `target_time`, plus "judge a fact as of said_at". Its `store` checks the evidence before inserting. If the verdict is true or false, it fetches `evidence_url` through the `fetch_article_text` tool's `execute` and requires `isGrounded(evidence_quote, '', text)`. On a miss it stores `unresolved` with reason `evidence quote not found: <original reason>`. On a fetch error it stores `unresolved` with reason `evidence fetch failed: <message>`.
- `src/llm.ts`: `ClaudeRequest.webSearch?: boolean`. CLI transport: when true, `--tools` gets `WebSearch` instead of `''`, and `WebSearch` is added to `--allowedTools`. HTTP transport: add Anthropic's server-side web search tool to `tools` (check the current tool type string with the claude-api skill). `Agent` gets an optional `webSearch?: boolean`, which `runAgent` passes through. Only `verdictAgent` sets it.
- CLI: `pnpm fiber verdicts [--limit N]` prints `checked`, counts by verdict, and cost.

- [ ] **Step 1: Write failing tests** in `test/verdict-price.test.ts`, using `d = (iso) => Date.parse(iso)`:

```ts
const pts = [['2024-01-01', 100], ['2024-06-01', 180], ['2024-12-31', 150]].map(([at, price]) => ({ at: d(at as string), price: price as number }));
test('price up by usd touches the bar before target', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: 170, unit: 'usd' }).verdict, 'true'));
test('price up by pct misses', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: 100, unit: 'pct' }).verdict, 'false'));
test('price down by x', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'down', value: 2, unit: 'x' }).verdict, 'false'));
test('null threshold value is unresolved', () =>
  assert.equal(settlePrice(pts, d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: null, unit: 'usd' }).verdict, 'unresolved'));
test('no data near target is unresolved', () =>
  assert.equal(settlePrice(pts.slice(0, 2), d('2024-01-01'), d('2024-12-31'), { direction: 'up', value: 500, unit: 'usd' }).verdict, 'unresolved'));
```

  In `test/verdicts.test.ts`, seed one video claim of each kind with a passing `v3` review and a title-sourced primary speaker. Then add these tests:
  - `verdictsOnce settles a price prediction in code`. Seed a `coingecko_cache` row for the range path. Assert one `method 'price'` row and no `verdict` llm_calls.
  - `agent verdict stands only when its quote is on the page`. Use a stub `run` answering `true` with quote `Firedancer launched on mainnet`, and a stub `fetch` returning an HTML page that contains that sentence. Assert `true`, `method 'agent'`. With a page that lacks it, assert `unresolved` and that the reason starts with `evidence quote not found`.
  - `opinions, undated predictions, failed reviews and unknown speakers are never due`. Assert `dueClaims` returns only the fact and the dated prediction.
  - `verdictsOnce twice writes no second verdict` (Review Focus 5).
  - `price prediction on an asset without coingecko id is unresolved` (Review Focus 4).
  - Add to `test/llm.test.ts`: `buildCliArgs enables WebSearch only when asked`.
- [ ] **Step 2: Run** `node --test test/verdict-price.test.ts test/verdicts.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `settlePrice`, the `llm.ts` option, `prompts/verdict/v1.md`, `run.ts` and the CLI case. Fetch price points with `cachedMarketData(db, '/coins/<id>/market_chart/range?vs_currency=usd&from=<said−1d>&to=<target+1d>', <ttl>)`. When `target_time` is more than 2 days in the past, use a 10-year TTL, as `CACHE_HISTORY` does.
- [ ] **Step 4: Run** `pnpm test`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(verdicts): settle video predictions and facts with cited evidence`.

### Task 7: Hit rate and open predictions in the web app

**Files:**
- Create: `db/migrations/032_hit_rates.sql`, `web/lib/predictions.ts`, `web/app/predictions/page.tsx`
- Modify: `web/app/people/[id]/page.tsx`, the site nav component that lists `/feed` (add `/predictions`)
- Test: `test/hit-rates.test.ts`

**Interfaces:**
- Produces: view `video_predictions(claim_id, statement, quote, video_id, t0, target_time, resolves_if, speaker_id, speaker_name, verdict, verdict_reason, counts boolean)`. A row exists for each video claim with `kind = 'prediction'` and `status <> 'retracted'`.
  - `speaker_id` is the primary `voices` speaker whose evidence `speaker_source` is not null, and is null otherwise.
  - `verdict` is the latest `claim_verdicts` row, or null.
  - `counts` = `claim_reviews.passed and speaker_id is not null`.
  - `t0` is the evidence span's `t0`, floored, for the `&t=` link.
  - `resolves_if` is `prediction->>'resolves_if'`, or a sentence built from the threshold for price predictions (`<asset> <above|below> <value> <unit> by <target_time>`).
- Produces: view `speaker_hit_rates(speaker_id, settled int, hits int, unresolved int, open int)` over `video_predictions where counts`. Here `settled` = true + false, `hits` = true, `unresolved` = unresolved verdicts, and `open` = rows without a verdict.
- Produces: `getSpeakerHitRate(id): Promise<{ settled; hits; unresolved; open; rate: number | null }>` in `web/lib/predictions.ts`. `rate` is null when `settled < 5`. Also `listOpenPredictions(): Promise<Row[]>`, where `verdict is null` and rows are ordered by `target_time nulls last, claim_id`.
- `/predictions` shows these columns: speaker (or "speaker unknown"), statement, quote, video link `https://www.youtube.com/watch?v=<id>&t=<t0>`, target date, and resolves if. `/people/[id]` gets a "Video predictions" section above the tabs with the hit rate line, such as `7 of 10 came true · 2 unresolved · 4 open`, or `3 settled · 4 open` below 5. Below that line it lists that person's rows from `video_predictions`, grouped as settled, open and unresolved. The heading says "from Solana videos".

- [ ] **Step 1: Write failing test** `test/hit-rates.test.ts`, `hit rate counts only reviewed, attributed, settled video predictions`. Seed one speaker with 6 video predictions:
  - 3 true and 2 false, all counting;
  - 1 true whose review failed.

  Also seed one prediction with a null `speaker_source`, and one article claim by the same speaker. Assert that `speaker_hit_rates` for that speaker is `{ settled: 5, hits: 3, unresolved: 0, open: 0 }`, and that `video_predictions` has 7 rows, of which 5 have `counts = true`.
- [ ] **Step 2: Run** `node --test test/hit-rates.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, then `web/lib/predictions.ts` and the two pages, following `web/lib/claims.ts` for pool use.
- [ ] **Step 4: Run** `pnpm test && pnpm --dir web test && pnpm --dir web build`. Expected: all PASS, and the build succeeds.
- [ ] **Step 5: Check on the real surface.** Run `pnpm web` and open `/predictions` and one `/people/<id>` with seeded data. Take a screenshot of each.
- [ ] **Step 6: Commit** `feat(web): show video prediction hit rates and open predictions`.

### Task 8: Video eval set and run report

**Files:**
- Modify: `src/pipeline/evals.ts`, `src/cli.ts`, `src/videos/fetch.ts`
- Test: `test/evals.test.ts`, `test/videos-fetch.test.ts`

**Interfaces:**
- Produces: `seedArgumentsSet(db, { stage = 'arguments', ... })`. Stage `'arguments-video'` freezes window inputs (`loadWindowInput`) from successful `video-v1` calls, one window per video for up to `n = 10` videos, with judge `v3`. It writes `eval/sets/arguments-video.json`. The existing `arguments` behavior is unchanged. The eval runner takes the same `stage` and runs `video-v1` against it. CLI: `pnpm fiber review-set arguments-video [--n 10]` and `pnpm fiber eval arguments-video`.
- Produces: `videosReport(db): Promise<Report>` and `pnpm fiber videos report`. It prints these numbers:
  - counts by `videos.status`;
  - hours of fetched video;
  - claims per hour by kind;
  - review pass rate per criterion (from `claim_reviews`);
  - the share of claims with a known speaker;
  - extraction cost per hour (`llm_calls` with steps `noise`, `arguments` and `review` on video subjects);
  - verdict cost, separately (`step 'verdict'`);
  - the verdict spread.

- [ ] **Step 1: Write failing tests.** `seedArgumentsSet for arguments-video freezes window examples`: assert the stage name, one example per video, and the labels seeded from a stub `v3` judge. `videosReport splits extraction and verdict cost`: seed `llm_calls` rows with known costs and assert both totals.
- [ ] **Step 2: Run** `node --test test/evals.test.ts test/videos-fetch.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** both.
- [ ] **Step 4: Run** `pnpm test`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(eval): video eval set and video run report`.

### Task 9: The 50-video run (operator-gated)

This task touches YouTube with the operator's throwaway account and spends LLM money, so it waits for the operator. They provide the cookies file and say go.

- [ ] **Step 1:** Run `pnpm fiber migrate` and `pnpm fiber videos list`.
- [ ] **Step 2:** Fetch 30 older videos with `pnpm fiber videos fetch --limit 30 --match 'Breakpoint 202[23]'`, then 20 recent ones by id. Pick the 20 from listing order (newest first) among titles matching `2025|2026` or listed first, and pass them with `--ids`. Expected: `blocked: null`. On a block, stop and report.
- [ ] **Step 3:** Run `pnpm fiber pipeline` until the video windows are argued, then `pnpm fiber review --windows --limit 500`.
- [ ] **Step 4:** Run `pnpm fiber review-set arguments-video --n 10`. The operator checks the 10 examples' quotes against the audio and corrects the labels.
- [ ] **Step 5:** Run `pnpm fiber verdicts --limit 200`, then `pnpm fiber videos report`.
- [ ] **Step 6:** Bring the report to the operator for the go or no-go on the full catalog.

---

## Deviations from the spec, for the operator to confirm

- **Speakers from the transcript give nothing with captions.** Existing speaker naming names diarized voices, and caption segments have none. So in this build a speaker is known only when the title names them. The transcript path starts working with approach A.
- **"Daily high or low" becomes "any daily price sample".** CoinGecko's `market_chart/range` gives one price per day for long ranges, not highs and lows. This is noted in code with the OHLC endpoint as the upgrade path.
- **Video spans go through the existing noise step** before they're argued, because stream windows need `noise = 'conversation'` turns. That adds one batched Haiku-class call per 40 spans to the cost the report measures.
- **The verdict agent needs web search, and none exists today.** Task 6 adds a `webSearch` option to `src/llm.ts`.
