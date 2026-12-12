# Topic Discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Once a day Fiber reads followed people's last 7 days of X posts, keeps the subjects enough distinct people talk about, and adds them as topics with match phrases and priceable markets. It then re-reads dropped posts that match.

**Architecture:** A pure verifier (`src/topics/verify.ts`) checks the AI's proposals against the real matcher and every rule in the spec. A discovery agent (`src/topics/discover.ts`) builds the input, calls the model through `runAgent`, and in its `store` transaction creates the topics and re-triages dropped posts. Moves read a discovered topic's `meta.targets` next to the fixed `macroProxies`. A CLI (`fiber topics discover | list | retract`) and a 24-hour throttle inside `pipelineOnce` drive it. Retraction goes through the revision path, so it can be undone.

**Tech Stack:** Node 26 TypeScript (type stripping), `node:test`, Postgres via `pg`, the existing `runAgent` and `llm_calls`.

**Spec:** `docs/superpowers/specs/2026-12-12-topic-discovery-design.md`

## Global Constraints

- Input: every X item (`source_id = 'x'`) from the last 7 days whose `author_id` is a followed person, `triage` in or out. Each is cut to its first 280 characters.
- Bar: distinct followed authors ≥ `max(2, round(followed / 60))`, where `followed` = person entities with `meta.follow = true`. `FIBER_TOPIC_MIN_AUTHORS` overrides it.
- Flood guard: a phrase is refused if it matches more than **15%** of the input posts.
- A phrase that is already an alias of any entity is refused. A subject with fewer than 2 surviving phrases is refused.
- Targets: 0 to 3, each one of `MACRO_MARKETS` (`src/classify.ts`), `cat:<id>` for `CATEGORY_IDS`, or `coin:<coingecko_id>` of an asset entity. Anything else is dropped.
- A retracted topic is blocked for good. Discovery never re-creates its id, and never accepts a phrase it had.
- Discovered topic shape: `id t:<slug>`, `type 'topic'`, `meta = { market: <slug>, targets: string[], discovered: { at, call_id, authors: string[], posts: string[] }, status: 'live' | 'retracted' }`. Phrases are `entity_aliases` rows with mode `word_ci`.
- Re-read: X items with `triage = 'out'` from the last 90 days that match a new topic become `triage = 'in'`, with `item_mentions` rows. Items already argued are not argued again.
- Discovery runs at most once per 24 hours from `pipelineOnce`, keyed on an `llm_calls` row with `step = 'topics'` and no error, the same way `story-merge` is throttled. It also runs on demand with `fiber topics discover`.
- `fiber seed` must leave discovered topics and their aliases untouched. It does today, because it only rewrites aliases of registry entities. A test pins this.
- One LLM call per discovery run. No call per post.
- No real LLM or Apify calls in tests.

## Review Focus

1. **The AI names posts or authors that don't support the subject.** The bar is counted from the matcher's hits on the input, never from the AI's `posts` list. Test in Task 1.
2. **A proposed phrase is a substring of a common word, or differs from an existing alias only in case.** The matcher is word-bounded and case-insensitive, and collision checks lowercase both sides. Test in Task 1.
3. **Two proposals in one run share a phrase or a slug.** Only the first is kept. Test in Task 1.
4. **A re-read post matches a new topic but already has an episode.** Its triage still flips and it gains its mention, but no second episode is built. Test in Task 2.
5. **A topic is retracted after claims were filed about it.** Its `about` edges are retracted, moves stop using its targets, and undo restores everything. Test in Task 4.

---

### Task 1: Verify proposals

**Files:**
- Create: `src/topics/verify.ts`
- Test: `test/topics-verify.test.ts`

**Interfaces:**
- Produces:
  - `type Proposal = { name: string; phrases: string[]; posts: number[]; targets: string[] }`
  - `type InputPost = { n: number; item_id: string; author_id: string; text: string }`
  - `type VerifyContext = { posts: InputPost[]; aliases: AliasRow[]; existingIds: Set<string>; blocked: { ids: Set<string>; phrases: Set<string> }; priceable: Set<string>; minAuthors: number; floodShare: number }`
  - `type Verified = { id: string; name: string; phrases: string[]; targets: string[]; authors: string[]; items: string[] }`
  - `verifyProposals(proposals: Proposal[], ctx: VerifyContext): { kept: Verified[]; refused: { name: string; reason: string }[] }`
  - `topicSlug(name: string): string` (lowercase, non-alphanumerics become `-`, trimmed, at most 40 characters)
  - `minAuthors(followed: number, env?: NodeJS.ProcessEnv): number`

Order of checks for each proposal:
1. Compute the slug. Refuse if `t:<slug>` is in `existingIds` or `blocked.ids`, or was already kept in this run.
2. Keep each phrase only if all of these hold: it is not an alias of any entity (case-insensitive); it is not in `blocked.phrases`; it was not kept earlier in this run; it matches at most `floodShare` of the posts.
3. Refuse if fewer than 2 phrases survive.
4. Run `buildMatcher` over the surviving phrases against every post. Refuse if the matched posts' distinct `author_id` count is below `minAuthors`.
5. Filter targets to `priceable` and keep the first 3.

Every refusal records a reason.

- [ ] **Step 1: Write the failing tests** in `test/topics-verify.test.ts`, with posts built in memory:
  - `a subject 2 followed people post about is kept, with only priceable targets`: with `minAuthors 2`, two authors write "yen carry trade unwinding". Targets `['coin:bitcoin', 'coin:made-up', 'rates']` with priceable `{coin:bitcoin, rates}` come back as `['coin:bitcoin', 'rates']`, and `authors` has 2 entries.
  - `the bar counts matched authors, not the AI's post list`: the proposal lists posts from 3 authors, but its phrases match only 1 author's posts, so it is refused with a reason containing `authors`.
  - `a phrase already an alias, in any case, is dropped`: the alias row is `"Carry Trade"` and the phrase is `"carry trade"`.
  - `a phrase matching more than 15% of posts is dropped`: 20 posts, a phrase in 4 of them, floodShare 0.15.
  - `fewer than 2 surviving phrases refuses the subject`.
  - `a retracted id or phrase is never re-created`.
  - `two proposals with the same slug or phrase: the first wins`.
  - `minAuthors scales with the follow list`: `minAuthors(138) === 2`, `minAuthors(180) === 3`, `minAuthors(300) === 5`, `minAuthors(10) === 2`, and `minAuthors(138, { FIBER_TOPIC_MIN_AUTHORS: '4' }) === 4`.
  - `topicSlug`: `topicSlug('Yen carry trade!') === 'yen-carry-trade'`.
- [ ] **Step 2: Run** `node --test test/topics-verify.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `src/topics/verify.ts`. Reuse `buildMatcher` from `src/triage.ts` for both the flood guard and the bar.
- [ ] **Step 4: Run** `node --test test/topics-verify.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/topics/verify.ts test/topics-verify.test.ts
git commit -m "feat(topics): verify proposed topics against the posts and the rules"
```

---

### Task 2: Discover, create, re-read

**Files:**
- Create: `src/topics/discover.ts`, `prompts/topics/v1.md`
- Test: `test/topics-discover.test.ts`

**Interfaces:**
- Consumes: Task 1's `verifyProposals`, `minAuthors`, `topicSlug`, `Proposal`, `InputPost`; `runAgent`, `loadPrompt` and `Agent` from `src/agent.ts`; `loadAliases` from `src/registry.ts`; `MACRO_MARKETS` and `CATEGORY_IDS` from `src/classify.ts`.
- Produces:
  - `TOPICS_PROMPT = 'v1'`
  - `loadDiscoveryInput(db: Db, now?: Date): Promise<{ posts: InputPost[]; existingTopics: string[]; priceable: string[]; ctx: VerifyContext }>`
  - `discoverOnce(db: Db, opts?: { run?: RunClaude; now?: Date }): Promise<{ proposed: number; created: string[]; refused: { name: string; reason: string }[]; reread: number; cost_usd: number }>`

Notes:
- The agent `id` is `'topics'`. The subject is `{ kind: 'entity', id: 'topics' }`.
- The message holds three things:
  - one line per post, `[n] @handle: text`;
  - the existing topic names;
  - the priceable list.
- The schema returns `{ topics: Proposal[] }`.
- `store` runs `verifyProposals`. For each kept proposal it inserts the entity, the `word_ci` aliases and `meta.discovered`, with `call_id` set to the call id. Then it re-reads, in the same transaction.
- When there are no input posts, `discoverOnce` returns without calling the model.
- The prompt asks for subjects that several authors discuss. Each subject has 2 to 6 phrases copied word for word from the posts, the post numbers that discuss it, and 0 to 3 targets from the list. Subjects that already exist in the existing-topic list are excluded, and no single-word generic phrase is allowed.

- [ ] **Step 1: Write the failing tests** in `test/topics-discover.test.ts`, inside `withSchema`, with a fake `run` that returns fixed proposals:
  - `a discovered topic is created with its phrases, targets and evidence`: 2 followed authors post about "yen carry trade" in the last 7 days, and the fake proposes it. Expect:
    - an entity `t:yen-carry-trade` whose `meta.status` is `'live'`, whose `meta.targets` is the filtered list, and whose `meta.discovered.authors` has length 2;
    - its `entity_aliases` rows;
    - one `llm_calls` row with `step = 'topics'`.
  - `dropped posts that match are re-read`: an out-triaged X post from 60 days ago contains the phrase. After the run its `triage` is `'in'` and it has an `item_mentions` row for the topic. A matching post from 100 days ago stays `'out'`.
  - `a re-read post that already has an episode is not built twice`: after the run, `buildXEpisodes` creates no new episode for it.
  - `posts by people not followed are not input`: the fake records its message, and an unfollowed author's post is absent from it.
  - `no posts, no call`.
  - `seed keeps discovered topics`: after a discovery, `seed(db)` still leaves the topic and its aliases.
- [ ] **Step 2: Run** `node --test test/topics-discover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `src/topics/discover.ts` and `prompts/topics/v1.md`.
- [ ] **Step 4: Run** `node --test test/topics-discover.test.ts test/topics-verify.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/topics/discover.ts prompts/topics/v1.md test/topics-discover.test.ts
git commit -m "feat(topics): discover topics from followed people's week of posts"
```

---

### Task 3: Moves use discovered targets

**Files:**
- Modify: `src/move-math.ts` (`moveTargets(targets: string[], extra?: ReadonlyMap<string, readonly string[]>)`: `extra` is consulted after `macroProxies`)
- Modify: `src/moves.ts` (`loadClaims` or its caller loads `market → targets` for live discovered topics, and `origins` passes that map to `moveTargets`)
- Test: `test/signal-moves.test.ts`, plus a DB test in `test/topics-discover.test.ts`

**Interfaces:**
- Consumes: discovered topic `meta.market` and `meta.targets` (Task 2).
- Produces: `moveTargets(targets, extra?)`. Every existing caller keeps working without `extra`.

- [ ] **Step 1: Write the failing tests:**
  - `test/signal-moves.test.ts` → `discovered markets map through extra`: `moveTargets(['yen-carry-trade'], new Map([['yen-carry-trade', ['coin:bitcoin', 'rates']]]))` deep-equals `['coin:bitcoin', ...moveTargets(['rates'])]`, deduplicated. A macro target inside `extra` expands through `macroProxies`.
  - `test/topics-discover.test.ts` → `a claim about a discovered topic gets moves on its targets`: a live claim with an `about` edge to the topic, plus fake prices. After the moves step, `claim_moves` has a row for `coin:bitcoin`. A retracted topic gets none.
- [ ] **Step 2: Run** both test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both test files, then `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/move-math.ts src/moves.ts test/signal-moves.test.ts test/topics-discover.test.ts
git commit -m "feat(topics): moves measure a discovered topic on its own targets"
```

---

### Task 4: CLI, daily run, retract and undo

**Files:**
- Create: `src/topics/retract.ts`
- Modify: `src/cli.ts` (`fiber topics discover`, `fiber topics list`, `fiber topics retract t:<slug> --reason TEXT`; usage string)
- Modify: `src/pipeline/run.ts` (`pipelineOnce` calls `discoverOnce` before `buildXEpisodes` when no successful `topics` call exists in the last 24 h)
- Modify: `src/edits.ts` (`undoRevision` handles `retract_topic`)
- Test: `test/topics-retract.test.ts`, plus `test/x-episodes.test.ts` or `test/pipeline.test.ts` for the throttle

**Interfaces:**
- Consumes: Task 2's `discoverOnce`; `revise` and `Actor` from `src/identity.ts`.
- Produces:
  - `retractTopic(db: Db, id: string, a: Actor): Promise<{ revisionId: string }>`. It works only on discovered topics, meaning those with `meta.discovered`, and throws `retract: t:x is not a discovered topic` otherwise. It sets `status: 'retracted'`, moves the phrases to `meta.retracted_phrases`, deletes the aliases, retracts the topic's `about` edges, and writes revision `retract_topic` whose `before` holds the phrases and edge ids.
  - `listTopics(db: Db): Promise<{ id: string; name: string; at: string; authors: number; phrases: string[]; targets: string[]; status: string }[]>`

- [ ] **Step 1: Write the failing tests** in `test/topics-retract.test.ts`:
  - `retract removes the topic from matching and claims`: the aliases are gone, the `about` edges are retracted, and status is `'retracted'`.
  - `a retracted topic is blocked from discovery`: a later `discoverOnce` with the same proposal creates nothing, and the refusal reason mentions `retracted`.
  - `undo restores the topic`: `undoRevision` puts back the aliases, un-retracts the edges, and sets status to `'live'`.
  - `retract refuses a hand-written topic`: `t:rates` throws.
  - `discovery runs at most once a day from the pipeline`: two `pipelineOnce` runs with a fake `run` produce one `topics` call.
- [ ] **Step 2: Run** `node --test test/topics-retract.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `src/topics/retract.ts`, the undo case, the CLI commands, and the throttled call in `pipelineOnce`. `fiber topics list` prints one line per topic: id, date, author count, phrases and targets.
- [ ] **Step 4: Run** `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/topics/retract.ts src/cli.ts src/pipeline/run.ts src/edits.ts test/topics-retract.test.ts
git commit -m "feat(topics): daily discovery in the pipeline; list, retract and undo"
```

---

### Task 5: First real discovery (local)

- [ ] **Step 1:** On the local DB, run `pnpm fiber poll --once` until the followed people's last 7 days are read (`fiber x report` shows cursors for most of them).
- [ ] **Step 2:** Run `pnpm fiber topics discover`. Record in the PR: proposed count, created topics with phrases and targets, refusals with reasons, re-read count, and cost.
- [ ] **Step 3:** Run `pnpm fiber pipeline --once --limit 20`, then `pnpm fiber moves --backfill`. Check that at least one claim has an `about` edge to a discovered topic, and that a `claim_moves` row exists on its targets.
- [ ] **Step 4:** Report the share of X posts triaged out before and after the run.
