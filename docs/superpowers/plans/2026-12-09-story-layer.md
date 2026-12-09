# Story Layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the claim-feed homepage with a ranked list of stable, cross-source stories, each with a cited brief and the CoinGecko market move after it.

**Architecture:** First fix the pipeline inputs: full text instead of headlines, a wider gate, and entities the agent may propose. Then add three agents in the existing `runAgent` + `llm_calls` pattern: a story desk that files each eligible claim into a story, a merge pass, and a brief writer whose output code checks against cited claims. Story membership is an `in_story` edge in the existing graph. Heat and moves are code only.

**Tech Stack:** Node 26 (TypeScript run directly), `node:test`, Postgres 16 with `pg_trgm`, Next.js app in `web/`.

**Spec:** `docs/superpowers/specs/2026-12-09-story-layer-design.md`

## Global Constraints

- A claim is shown only if its quote is found verbatim in the source (`isGrounded`). Unchanged.
- Code computes every number. The AI never writes a number that its cited claims don't contain.
- Moves read "move after", never "caused", and always sit next to a benchmark.
- Pages never call an LLM or CoinGecko while rendering.
- Every LLM step runs through `runAgent` (`src/agent.ts`) and leaves one `llm_calls` row, keyed by `step`, `prompt_version`, `subject_kind` and `subject_id`. Pending-work queries skip subjects that already have a successful call at the current version, and cap retries at `MAX_ATTEMPTS`, as `pendingEventClaims` in `src/pipeline/resolve.ts` does.
- A claim belongs to at most one active `in_story` edge.
- A story's id never changes once created. A merge keeps the older story.
- Headline-only threshold: `MIN_ARTICLE_CHARS = 300`. It applies to sources of kind `rss` and `coingecko`. Telegram and streams are exempt.
- A story reaches the homepage only with at least 3 live claims from at least 2 distinct sources.
- Brief trigger: a story with at least 3 live claims and no brief, or at least 3 new live claims since its last brief.
- A story closes after 72h with no new claim.
- Heat is `distinct sources with a claim in the last 24h × ln(1 + live claims in the last 24h)`. The ▲/▼ delta compares it against the same formula over the 24h before.
- US stocks are priced via CoinGecko tokenized-stock coins, labelled "<TICKER> via tokenized stock".
- Tests use `withSchema` from `test/schema.ts` and a fake `RunClaude`. No test calls a real model or CoinGecko.

## Review Focus

1. **A story claim later merged or retracted.** Story counts, heat and briefs read only `live` claims. A brief item whose cited claims are all no longer live is hidden at render. Test in Task 7.
2. **The desk answers with a story that was merged after its candidates were read.** `store` follows `merged_into` to the surviving story, and never files into a `merged` row. Test in Task 5.
3. **Two calls propose the same new entity** ("Nvidia" and "NVIDIA Corp" in one pass). The second resolves to the first through alias match or `on conflict do nothing`, and never creates a duplicate row. Test in Task 4.
4. **A story with no tradable entity** (a Senate vote). It shows no market block and writes no `story_moves` row. It is never shown as zero or estimated. Test in Task 8.
5. **A brief cites a percentage written differently from the claim** ("17.9%" vs "17.94%"). That counts as a number missing from the cited claims, so the brief is rejected. Rounding is not allowed. Test in Task 7.

---

### Task 1: Schema for stories

**Files:**
- Create: `db/migrations/030_stories.sql`
- Modify: `src/graph.ts:3` (add `'in_story'` to `RELS`)
- Modify: `src/agent.ts` (`Subject.kind` gains `'story'`)
- Test: `test/graph-schema.test.ts`

**Interfaces:**
- Produces: the tables `stories`, `story_briefs` and `story_moves`, the edge rel `in_story` (`src_kind 'claim'`, `dst_kind 'story'`), and `Subject.kind 'story'`.

- [ ] **Step 1: Write the failing test** `in_story edge links a claim to a story`.
  - Insert a story (`title 'Quantum threat', opened_at, last_claim_at`) and a claim.
  - Call `addEdge(tx, { src_kind: 'claim', src_id, rel: 'in_story', dst_kind: 'story', dst_id })`.
  - Assert the returned id is not null.
  - Assert that inserting a story with `status 'merged'` and `merged_into null` throws `/check/`.
- [ ] **Step 2: Run** `node --test test/graph-schema.test.ts`. Expected: FAIL (`relation "stories" does not exist`).
- [ ] **Step 3: Write the migration.**
  - `stories` and `story_briefs` exactly as in the spec's Data shape.
  - `story_moves (story_id bigint references stories on delete cascade, target text, start_price double precision not null check (start_price > 0), end_price double precision not null check (end_price > 0), pct_move double precision not null, benchmark text not null, benchmark_pct double precision not null, data_source text not null, label text, computed_at timestamptz not null default now(), primary key (story_id, target))`.
  - `alter table edges drop constraint edges_rel_check, add constraint edges_rel_check check (rel in (... existing nine ..., 'in_story'))`.
  - `create unique index edges_one_story on edges (src_id) where rel = 'in_story' and retracted_at is null`. This enforces "one story per claim" in the database.
  - `create index stories_open on stories (last_claim_at) where status = 'open'`.
- [ ] **Step 4: Run** `node --test test/graph-schema.test.ts`. Expected: PASS. Then run `pnpm test` and expect it to be green.
- [ ] **Step 5: Commit** `feat(db): stories, briefs and story moves`.

### Task 2: Full text before extraction

**Files:**
- Modify: `src/images.ts` (add `fetchArticleText`)
- Modify: `src/pipeline/episodes.ts:40-60` (skip short items)
- Modify: `src/pipeline/run.ts` `pipelineOnce` (call `fetchArticleText` before `buildArticleEpisodes`)
- Test: `test/episodes.test.ts`, `test/images.test.ts`

**Interfaces:**
- Produces:
  - `export const MIN_ARTICLE_CHARS = 300` in `src/pipeline/episodes.ts`.
  - `export async function fetchArticleText(db: Db, opts?: { limit?: number; concurrency?: number; maxAgeDays?: number | null; lookUp?: (url: string) => Promise<Page> }): Promise<{ checked: number; found: number; none: number; retry: number }>` in `src/images.ts`.

- [ ] **Step 1: Write failing tests.**
  - `episodes skip headline-only rss and coingecko items`. Seed an `rss` item with a 120-char body and no `article_text`, plus one with an 800-char body. Run `buildArticleEpisodes`. Assert exactly one episode, for the long item.
  - `telegram items are exempt`. A 120-char `telegram` item still becomes an episode.
  - `fetchArticleText fills article_text for short triaged-in items`. Use a fake `lookUp` returning `{ outcome: 'found', text: 'x'.repeat(900), image: null }`. Assert `article_text` length is 900 and `image_checked_at` is set. Assert a `triage = 'out'` item is not fetched.
- [ ] **Step 2: Run** `node --test test/episodes.test.ts test/images.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `fetchArticleText` selects items where `triage = 'in'`, `image_checked_at is null`, `src.kind in ('rss','coingecko')` and `length(coalesce(article_text, body)) < MIN_ARTICLE_CHARS`, newest first. It reuses the `fetchImages` worker loop. Inject `lookUp` for tests.
  - `buildArticleEpisodes` adds `and (src.kind not in ('rss','coingecko') or length(coalesce(i.article_text, i.body)) >= $MIN)`.
- [ ] **Step 4: Run** the same tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pipeline): fetch full text and skip headline-only items`.

### Task 3: Wide gate for unmatched items

**Files:**
- Create: `prompts/gate/v2.md`
- Modify: `src/gate.ts`
- Modify: `src/pipeline/run.ts` `pipelineOnce` (call `gateUntriaged` first, before `fetchArticleText`)
- Test: `test/gate.test.ts` (new)

**Interfaces:**
- Produces:
  - `export const WIDE_GATE_VERSION = 'gate-v2'`.
  - `export async function gateUntriaged(db: Db, opts?: { limit?: number | null; maxAgeDays?: number | null; run?: RunClaude }): Promise<{ checked: number; admitted: number; cost_usd: number }>`.
- `askGate` gains an optional `prompt` URL and `version`. `gate-v1` behaviour is unchanged.

- [ ] **Step 1: Write failing tests.**
  - `gateUntriaged admits a market-relevant unmatched item`. Seed `rss` item `triage 'out'`, title "Jensen Huang testifies before Senate on AI chip exports". The fake run returns `{ extract: true, reason: 'policy on chips' }`. Assert `triage = 'in'`, and one `llm_calls` row with `step 'gate'`, `prompt_version 'gate-v2'`, `subject_kind 'item'`.
  - `gateUntriaged is idempotent`. A second call makes no new model call.
  - `gateUntriaged ignores telegram and items older than maxAgeDays`.
  - `a no keeps the item out`.
- [ ] **Step 2: Run** `node --test test/gate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `prompts/gate/v2.md`.** Copy v1, then make these changes.
  - The question becomes "a specific, new claim relevant to financial markets, a listed company, a crypto asset, or the economy".
  - Candidate entities may be empty.
  - Keep the "when unsure, answer yes" line.
- [ ] **Step 4: Implement `gateUntriaged`.**
  - It selects `triage = 'out'` items from `rss`/`coingecko` sources with `published_at > now() - maxAgeDays` (default 7) and no successful `gate-v2` call. It caps attempts at 3.
  - Run `askGate` with empty candidates. Store the call via the `gateItem` insert, with `subject_kind 'item'`. A yes runs `update items set triage = 'in'`.
- [ ] **Step 5: Run** the tests. Expected: PASS. Then `pnpm test` green.
- [ ] **Step 6: Commit** `feat(gate): admit market-relevant items the registry misses`.

### Task 4: Agent-proposed entities

**Files:**
- Create: `prompts/arguments/v6.md` (copy of v5, plus a "new entities" section)
- Modify: `src/pipeline/arguments.ts` (draft type, schema, parse; `ARGUMENTS_PROMPT = 'v6'`)
- Create: `src/pipeline/new-entities.ts`
- Modify: `src/pipeline/run.ts` `argumentsAgent.store` (create entities before `mergeArguments`)
- Test: `test/new-entities.test.ts`, `test/arguments.test.ts`

**Interfaces:**
- Produces:
  - `export type NewEntityDraft = { key: string; name: string; type: 'person' | 'org' }`. `ArgumentsDraft` gains `new_entities: NewEntityDraft[]`. A claim's `about`, `stance.entity_id` and `speaker.entity_id` may name `new:<key>`.
  - `export async function createAgentEntities(tx: pg.PoolClient, drafts: NewEntityDraft[], callId: string): Promise<Map<string, EntityId>>` in `src/pipeline/new-entities.ts`. It maps `new:<key>` to the real id.
  - `export function entityId(type: 'person' | 'org', name: string): EntityId` returns `p:<slug>` or `o:<slug>`. Slug: lowercase, ASCII-fold, non-alphanumerics become `-`, trimmed.

- [ ] **Step 1: Write failing tests.**
  - `entityId('person', 'Jensen Huang')` equals `'p:jensen-huang'`. `entityId('org', 'NVIDIA Corp.')` equals `'o:nvidia-corp'`.
  - `createAgentEntities reuses an alias match`. Seed `o:tesla` with alias `Tesla`. A draft `{ key: 't', name: 'Tesla', type: 'org' }` maps to `o:tesla` and inserts no row.
  - `createAgentEntities creates once` (Review Focus 3). Two drafts `Nvidia` and `NVIDIA` in one call give one row, with `meta->>'origin' = 'agent'` and an alias row for each name.
  - In `test/arguments.test.ts`, `claims about a new entity are filed`. A fake run returns a claim with `about: ['new:n']` and `new_entities: [{ key: 'n', name: 'Nvidia', type: 'org' }]`. Assert one live claim with an `about` edge to `o:nvidia`.
- [ ] **Step 2: Run** `node --test test/new-entities.test.ts test/arguments.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Alias lookup is a case-insensitive match against `entity_aliases`, then `canonical()`.
  - Insert with `on conflict (id) do nothing`, plus an alias row with `mode 'word_ci'`.
  - In `store`, replace `new:` ids in the draft before `mergeArguments`, and add the new entities to `candidates` with their type. New orgs then go through the existing tradable verifier like any untradable org.
- [ ] **Step 4: Run** the tests. Expected: PASS. Then `pnpm test` green.
- [ ] **Step 5: Commit** `feat(arguments): let the agent propose people and orgs`.

Note: bumping `ARGUMENTS_PROMPT` to `v6` makes the pipeline re-argue every article episode inside `--max-age-days`, and the retract-on-new-version path replaces the old claims. That is the spec's backfill. Task 10 runs it on purpose.

### Task 5: Eligibility and the story desk

**Files:**
- Create: `prompts/story/v1.md`
- Create: `src/pipeline/stories.ts`
- Test: `test/stories.test.ts`

**Interfaces:**
- Consumes: `in_story` and `stories` (Task 1), `runAgent`, `addEdge`, `loadCard` from `src/pipeline/resolve.ts`.
- Produces:
  - `export const ELIGIBLE_SQL: string`. A SQL boolean over alias `c` (a claims row). It carries the spec's three rules plus "the claim's evidence episode is not a short `rss`/`coingecko` item".
  - `export const STORY_PROMPT = 'v1'`.
  - `export type StoryCandidate = { id: string; title: string; recent: string[] }`.
  - `export type StoryAnswer = { story_id: string } | { new_title: string } | { none: true }`.
  - `export async function storyCandidates(db: Db, claimId: string): Promise<StoryCandidate[]>`. It returns at most 20 open stories, ranked by shared `about` entities, then shared `refers_to` events, then `word_similarity(title, statement)`.
  - `export async function storyAgent(version?: string): Promise<Agent<{ claim: ClaimCard; candidates: StoryCandidate[] }, StoryAnswer, { story_id: string | null; created: boolean }>>` with `id: 'story'`.
  - `export async function storiesOnce(db: Db, opts?: { limit?: number | null; run?: RunClaude; since?: Date }): Promise<{ calls: number; filed: number; created: number; none: number; errors: number; cost_usd: number }>`.

- [ ] **Step 1: Write failing tests.**
  - `price prints are not eligible`. A claim `certain`, `target 'price'`, with no prediction is not returned by the pending query.
  - `desk opens a story then files into it`.
    - Claim A answers `{ new_title: 'Quantum threat to crypto' }`. Assert a `stories` row exists and A has an `in_story` edge to it.
    - Claim B, sharing an entity with A, gets that story among its candidates. It answers `{ story_id }`. Assert B's edge points to the same story, and that `last_claim_at` equals B's `first_said_at`.
  - `a story_id not among candidates is dropped`. The claim stays storyless and `llm_calls.dropped` names it.
  - `desk follows merged_into` (Review Focus 2). Candidates are read, the story is then merged into S2, and the answer names the merged story. Assert the edge goes to S2.
  - `none is re-offered when a story opens on its entities`. Claim C answers `{ none: true }`. Later claim D opens a story about the same entity. On the next `storiesOnce`, C is pending again (its `none` call is older than the story's `created_at`).
  - `re-running files nothing new`. A second `storiesOnce` makes zero calls.
- [ ] **Step 2: Run** `node --test test/stories.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `prompts/story/v1.md`.**
  - A story is a developing situation a trader follows over days, such as "Quantum threat to crypto security".
  - It is narrower than an asset ("Bitcoin" is never a story) and wider than one event.
  - Pick an existing story when the claim advances or comments on it. Otherwise open a new one with a neutral title of at most 8 words and no date. Answer none for a one-off with no follow-up.
- [ ] **Step 4: Implement `stories.ts`.**
  - The pending query is eligible live claims since `since` (default 14 days) with no active `in_story` edge, and either no successful `story` call at `STORY_PROMPT`, or a `none` answer whose call predates a story created later that shares an `about` entity. Retries cap at `MAX_ATTEMPTS`.
  - `store` resolves `merged_into` (loop until the status is not `merged`), inserts the story for `new_title` with `opened_at = last_claim_at = claim.first_said_at`, adds the edge, and updates `last_claim_at = greatest(...)`, reopening a `closed` story.
  - Model: `haiku`.
- [ ] **Step 5: Run** the tests. Expected: PASS.
- [ ] **Step 6: Commit** `feat(stories): file eligible claims into stories`.

### Task 6: Story merge, retire, and claim-merge rule

**Files:**
- Create: `prompts/story-merge/v1.md`
- Modify: `src/pipeline/stories.ts`
- Modify: `src/pipeline/resolve.ts` `mergePair` (in_story rule)
- Test: `test/stories.test.ts`, `test/resolve.test.ts`

**Interfaces:**
- Produces:
  - `export async function mergeStories(tx: pg.PoolClient, survivorId: string, loserId: string, callId: string | null): Promise<number>`. It returns the number of edges moved. The survivor is the story with the earlier `opened_at`, decided by the caller.
  - `export function retireStories(db: Db, now?: Date): Promise<number>`. It closes open stories whose `last_claim_at < now - 72h`.
  - `export async function storyMergeOnce(db: Db, opts?: { run?: RunClaude; minShared?: number }): Promise<{ pairs: number; merged: number; calls: number; cost_usd: number }>`. Agent `id: 'story-merge'`, `subject_kind 'pair'`, `subject_id '<lowId>:<highId>'`. Answer schema `{ same: boolean, reason: string }`.

- [ ] **Step 1: Write failing tests.**
  - `mergeStories moves edges and keeps the survivor id`. Two stories with 2 claims each. After the merge, the 4 claims each have one active edge to the survivor, the loser has `status 'merged'` and `merged_into` set, and 2 retracted edges remain.
  - `retireStories closes stale stories only`. 73h idle closes it. 71h stays open.
  - `storyMergeOnce pairs only stories sharing at least minShared about-entities` (default 2) and asks each pair once.
  - In `test/resolve.test.ts`, `claim merge keeps one story`. The survivor has story S1 and the loser has S2. After `mergePair`, the survivor has exactly one active `in_story` edge, to S1. When the survivor has none, it gains the loser's.
- [ ] **Step 2: Run** `node --test test/stories.test.ts test/resolve.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - In `mergePair`, after the `COPIED` insert, copy the loser's active `in_story` edge to the survivor only when the survivor has none. The `edges_one_story` index backs this up. Leave `'in_story'` out of `COPIED`.
  - The merge prompt is "Are these two the same developing situation? Same situation means a reader would expect them on one page." Show each story's title and 5 latest claim statements.
- [ ] **Step 4: Run** the tests. Expected: PASS. Then `pnpm test` green.
- [ ] **Step 5: Commit** `feat(stories): merge duplicate stories and retire stale ones`.

### Task 7: Brief writer and its checker

**Files:**
- Create: `prompts/story-brief/v1.md`
- Create: `src/pipeline/brief.ts`
- Test: `test/brief.test.ts`

**Interfaces:**
- Produces:
  - `export type BriefItem = { text: string; claims: string[] }`.
  - `export type Brief = { headline: string; timeline: (BriefItem & { date: string })[]; views: (BriefItem & { stance: 'bullish' | 'bearish' | 'neutral' })[]; open_questions: BriefItem[] }`.
  - `export type BriefClaim = { id: string; statement: string; quote: string; speaker: string | null; stance: string | null; source_id: string; first_said_at: Date }`.
  - `export function checkBrief(brief: Brief, claims: BriefClaim[]): string[]`. It returns the reasons for rejection. Empty means the brief passes.
  - `export function numbersIn(text: string): string[]`. It returns numeric tokens, normalised by stripping `,` and a trailing `.`. `$48,000` becomes `48000` and `17.94%` becomes `17.94`.
  - `export async function briefsOnce(db: Db, opts?: { run?: RunClaude; limit?: number | null }): Promise<{ calls: number; written: number; rejected: number; cost_usd: number }>`. Agent `id: 'story-brief'`, `subject_kind 'story'`. The `subject_id` is `'<storyId>@<liveClaimCount>'`, so a grown story gets a new call and a retry doesn't.

- [ ] **Step 1: Write failing tests.**
  - `checkBrief accepts a fully cited brief`. Expect `[]`.
  - `checkBrief rejects a claim id outside the story`. Expect `['timeline 0 cites 999, not in story']`.
  - `checkBrief rejects an uncited item`.
  - `checkBrief rejects a number not in cited claims`. The item text "Bitcoin fell 20%" cites a claim saying "down 17.94%". Expect a reason containing `'20'`.
  - `checkBrief rejects rounded numbers` (Review Focus 5). "17.9%" against "17.94%" is rejected.
  - The headline also has to pass the number rule against all of the story's claims.
  - `briefsOnce stores a passing brief and skips a failing one`. A failing brief leaves no `story_briefs` row, the earlier version stays, and `llm_calls.dropped` holds the reasons.
  - `briefsOnce waits for 3 new claims`. With 4 claims and a brief written at 4, adding 2 makes no call and adding a 3rd makes one.
  - `retracted claims leave the brief` (Review Focus 1). This is the web half, in Task 9: `getStory` drops a brief item whose cited claims are all non-live.
- [ ] **Step 2: Run** `node --test test/brief.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the prompt.**
  - Write only from the claims given.
  - Every item lists the claim ids it rests on.
  - Copy numbers exactly as the claims state them.
  - Dates go only in the timeline `date` field, never in `text`, because the number check would reject a day number that the claims don't contain.
  - Never say a claim caused a price move.
  - The `views` items name the speaker when the claim has one.
  - At most 6 timeline items, 4 views, and 3 open questions.
- [ ] **Step 4: Implement** `checkBrief`, `numbersIn` and `briefsOnce`. `parse` runs `checkBrief`. A non-empty result throws, so `runAgent` stores the reasons as the call's error. Model: `sonnet`.
- [ ] **Step 5: Run** the tests. Expected: PASS.
- [ ] **Step 6: Commit** `feat(stories): cited briefs checked against their claims`.

### Task 8: Story moves

**Files:**
- Create: `src/story-moves.ts`
- Modify: `src/cli.ts` `case 'moves'` (call `computeStoryMoves` after `computeMoves`)
- Test: `test/story-moves.test.ts`

**Interfaces:**
- Consumes: `coinMove` and `poolMove` from `src/move-prices.ts`, `benchmarkFor` from `src/move-math.ts`, `TRADABLE_SQL` from `src/registry.ts`, `stories` and `story_moves` (Task 1).
- Produces:
  - `export function storyTargets(entities: { id: string; type: string; meta: Record<string, unknown> }[]): { target: string; label: string | null }[]`.
    - An asset maps to itself with a null label.
    - An org with `meta.coingecko_stock_id` maps to `cg:<stock id>` with the label `'<us_ticker> via tokenized stock'`.
    - Anything else is dropped.
  - `export async function computeStoryMoves(db: Db, now?: number): Promise<{ stories: number; moves: number }>`.

- [ ] **Step 1: Write failing tests.**
  - `storyTargets maps a tokenized stock`. `o:tesla` with `{ us_ticker: 'TSLA', coingecko_stock_id: 'tesla-xstock' }` gives `{ target: 'cg:tesla-xstock', label: 'TSLA via tokenized stock' }`.
  - `a story with no tradable entity writes no move` (Review Focus 4).
  - `computeStoryMoves upserts one row per target`. Seed `coingecko_cache` with fixture prices the way `test/moves-job.test.ts` does. Assert `pct_move` and `benchmark_pct` match a hand-computed literal.
- [ ] **Step 2: Run** `node --test test/story-moves.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Process open stories with 3 or more live claims. Targets are the tradable `about` entities across live claims, at most 5, ranked by claim count.
  - The move runs from `opened_at` to `now`. Choose the price source the same way `computeMoves` does: a pinned Solana pool uses `poolMove`, otherwise `coinMove`. If that choice is inline in `moves.ts`, extract it as `export function priceSource(...)` and reuse it.
  - A null move writes nothing. Upsert on `(story_id, target)`.
- [ ] **Step 4: Run** the tests. Expected: PASS. Then `pnpm test` green.
- [ ] **Step 5: Commit** `feat(moves): market move after each story`.

### Task 9: Web, story homepage and story page

**Files:**
- Create: `web/lib/stories.ts`, `web/lib/stories.test.ts`
- Create: `web/app/stories/[id]/page.tsx`, `web/components/StoryRow.tsx`
- Modify: `web/app/page.tsx` (story list replaces `ClaimFeed`; keep the rail and market board)
- Modify: `web/components/Sidebar.tsx` (add a "Claims" link to `/claims`, if not already present)

**Interfaces:**
- Produces:
  - `export type StoryRowView = { id: string; title: string; heat: number; heat_prev: number; day: number; claims: number; sources: number; headline: string | null; moves: { target: string; label: string | null; pct_move: number; benchmark: string; benchmark_pct: number }[] }`.
  - `export async function listStories(db?: pg.Pool): Promise<StoryRowView[]>`. It returns open stories with 3 or more live claims and 2 or more sources, ordered by heat descending, limited to 15.
  - `export async function getStory(id: string, db?: pg.Pool): Promise<{ story: StoryRowView; brief: Brief | null; claims: ClaimView[]; moves: StoryRowView['moves'] } | null>`. It follows `merged_into`, and the caller redirects when the id differs.

- [ ] **Step 1: Write failing tests** in `web/lib/stories.test.ts`, following the `web/lib/claims.test.ts` setup.
  - `heat uses distinct sources and live claims in 24h`. 3 claims from 2 sources in the last 24h give `heat = 2 * Math.log(4)`.
  - `stories under 3 claims or 1 source are hidden`.
  - `getStory hides a brief item whose claims are all retracted` (Review Focus 1).
  - `getStory of a merged story returns the survivor`.
- [ ] **Step 2: Run** `pnpm --dir web test`. Expected: FAIL.
- [ ] **Step 3: Implement the lib, then the pages.**
  - The row shows: title, ▲/▼ from `heat` vs `heat_prev`, "day N", "N claims · M sources", the headline, and up to 2 moves rendered with the existing `MoveStrip` wording ("move after", benchmark beside it).
  - The story page sections, in order:
    - headline
    - What happened (timeline)
    - Who says what (views grouped by stance)
    - Market after (only when moves exist)
    - Open questions
    - All claims grouped by date (reuse `ClaimItem`)
    - Sources
  - Each brief item links its claim ids to `/claims/[id]`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): story homepage and story page`.

### Task 10: Wire the loop, backfill, and verify on real data

**Files:**
- Modify: `src/cli.ts` `case 'pipeline'` (after `resolveOnce`: `storiesOnce`, `retireStories`, `storyMergeOnce` when no `story-merge` call ran in the last 24h, then `briefsOnce`, logging one line each)
- Modify: `src/cli.ts` (new `case 'stories'` with `--since YYYY-MM-DD` and `--once`, running the same four steps)
- Modify: `README.md` (a "Stories" paragraph under the run steps)

- [ ] **Step 1: Wire the commands**, following the log style of the existing `resolve` line.
- [ ] **Step 2: Run** `pnpm test`. Expected: all green.
- [ ] **Step 3: Backfill on the local `fiber` DB.**
  ```sh
  pnpm fiber pipeline --once --max-age-days 9   # gate v2, full text, arguments v6 re-argue
  pnpm fiber stories --since 2026-12-01 --once
  pnpm fiber moves --once
  ```
  Record the cost lines from each.
- [ ] **Step 4: Check the acceptance queries, and record the outputs in the PR description.**
  - Quantum lands in at most 2 open stories: `select s.id, s.title, count(*) from edges e join stories s on s.id::text = e.dst_id join claims c on c.id::text = e.src_id where e.rel = 'in_story' and e.retracted_at is null and c.statement ~* 'quantum' and s.status = 'open' group by 1,2 order by 3 desc`. The top 1 or 2 rows hold most of the quantum claims, and no title is just "Bitcoin".
  - Jensen Huang and Tesla/SpaceX each have a story with at least 3 claims from at least 2 sources.
  - `select count(*) from story_briefs` is greater than 0, and every row passes `checkBrief` when re-run (one-off script in the PR).
  - Re-running `pnpm fiber stories --once` changes no `in_story` edge: compare `select count(*), max(id) from edges where rel = 'in_story'` before and after.
- [ ] **Step 5: Open `pnpm web` and check the real page.** Load `/` and one story page, and record a short screen capture for the PR. The founder reviews the top 10.
- [ ] **Step 6: Commit** `feat(stories): run the story desk in the pipeline loop`.
