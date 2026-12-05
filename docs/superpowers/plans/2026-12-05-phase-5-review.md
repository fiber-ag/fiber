# Phase 5: Review agent and per-stage eval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `review` agent scores each claim the arguments stage (4b) files on five criteria. A frozen, hand-labeled eval set lets one command score any arguments prompt version and store the result, so v1 and v2 can be compared on `/monitor` before a person promotes one.

**Architecture:** The review agent is one more `Agent` on `src/agent.ts`. Its verdicts live only in its `llm_calls.output`, keyed by the call it reviewed (`subject_kind = 'call'`) or by an eval example (`subject_kind = 'eval'`). That makes every review and every eval call idempotent and cached per prompt version, with no new results table. One new table, `eval_runs`, stores the summary scores of each eval run. Eval sets are JSON files in the repo, one per stage, with frozen inputs, so a run never depends on what the live database holds and never writes to the graph.

**Tech Stack:** Node 26 native TypeScript, `node:test`, Postgres 16 via `pg`, Next.js 16 (`web/`), models through `src/llm.ts`.

**Spec:** `docs/superpowers/specs/2026-12-05-agent-pipeline-design.md` (build step 5, "Quality and evaluation", "Working memory: Promotion"). Phase 1 plan: `docs/superpowers/plans/2026-12-05-pipeline-foundation-articles.md`.

## Global Constraints

- Postgres 16 with `pg_trgm` only. No new npm dependencies. Models only through `src/llm.ts`.
- Code computes every number. The model writes only booleans and a note; rates, counts and costs come from code.
- The review agent reports. It never edits claims, edges or prompts.
- A prompt file is never edited once calls exist for its version; changes go in a new `vN.md`.
- `ARGUMENTS_PROMPT` stays `'v1'`. Promotion to v2 is a person's decision, made from the eval scores. This plan does not promote.
- Model-only labels are not ground truth. A label counts only when a person has set its `by` to their name.
- Migration number is `021`. Streams owns 019, Resolution owns 020.
- Never read or print `.env`. Real runs use `node src/cli.ts …` (no `--env-file`; `DATABASE_URL` defaults to `postgres://localhost:5432/fiber`).
- Tests run with `pnpm test` against `TEST_DATABASE_URL`, one file at a time, in a per-test schema as `test/pipeline.test.ts` does.
- In `web/`, touch only `web/lib/monitor.ts`, `web/app/monitor/page.tsx`, and the `review` node and its one edge in `web/components/PipelineFlow.tsx`.
- Work on branch `feat/phase-5-review`. Commit; do not push or merge.

## Review Focus

1. **The review answer skips a claim, repeats one, or names a key that was not filed.** The call is stored as an error and retried (up to 3 attempts); no partial verdicts are scored. Test in Task 1.
2. **An arguments call that filed nothing** (empty draft, or every claim dropped). It is not sent to review, and it still counts in the eval's `episodes` and `drafted`. Test in Task 2 and Task 3.
3. **An eval run repeated with the same prompt versions.** It makes no model calls (all cached in `llm_calls`) and stores a second `eval_runs` row with the same scores. Test in Task 3.
4. **An eval run writes nothing to the graph.** No `claims`, `edges`, or retraction of live claims, even though it runs the same `arguments` agent. Test in Task 3.
5. **Eval calls showing up as production work.** The monitor's arguments counts (drafted, drops, pending, last call) ignore `subject_kind = 'eval'`. Checked in Task 5 by the query filters and the page render.

---

## File structure

| File | Responsibility |
|---|---|
| `prompts/review/v1.md` | Review instructions for arguments output: the five criteria |
| `src/pipeline/review.ts` | Review agent (schema, message, key check), `reviewClaims`, `scoreReviews`, `reviewOnce` (production sampling) |
| `src/pipeline/evals.ts` | Eval set files, `seedArgumentsSet`, `evalArguments`, `evalReview`, the `STAGE_EVALS` map |
| `src/pipeline/run.ts` | Extract `loadEpisodeInput(db, episodeId)` from `pendingEpisodes` |
| `src/agent.ts` | `Subject.kind` gains `'call'` and `'eval'` |
| `db/migrations/021_eval_runs.sql` | `eval_runs` table |
| `eval/sets/arguments.json` | Frozen arguments eval set with reference drafts and labels (written by Task 6) |
| `prompts/arguments/v2.md` | The v2 candidate from the phase 1 follow-ups |
| `src/cli.ts` | `review`, `review-set`, `review-eval` commands |
| `web/lib/monitor.ts`, `web/app/monitor/page.tsx`, `web/components/PipelineFlow.tsx` | Review node live, review scores table, eval runs table |
| `test/review.test.ts`, `test/evals.test.ts` | Tests |

**How stages 2 and 3 plug in.** Each stage adds `eval/sets/<stage>.json` and one entry in `STAGE_EVALS` (`(db, opts) => Promise<EvalResult>`). Noise and resolution labels are direct answers (a span's noise label, a pair's same/not-same), so their entries score by code against labels and need no judge. The `review` agent's prompt is per stage (`prompts/review/` covers arguments now); a stage that wants a model judge adds its own review prompt directory and agent id (`review-<stage>`), reusing `reviewClaims`' pattern. The monitor's eval table and `eval_runs` already key by `stage`.

---

### Task 1: Review agent and scores

**Files:**
- Create: `prompts/review/v1.md`, `src/pipeline/review.ts`, `test/review.test.ts`
- Modify: `src/agent.ts` (`Subject.kind`: add `'call' | 'eval'`)

**Interfaces:**
- Consumes: `Agent`, `loadPrompt`, `runAgent`, `Subject` from `src/agent.ts`; `EpisodeInput`, `ArgumentsDraft` from `src/pipeline/arguments.ts`; `ReadyClaim`, `mergeArguments` from `src/pipeline/merge.ts`.
- Produces:
  - `REVIEW_PROMPT = 'v1'`
  - `CRITERIA = ['grounded', 'faithful', 'entities', 'target', 'no_outlet'] as const`; `type Criterion = (typeof CRITERIA)[number]`
  - `type Verdict = { key: string } & Record<Criterion, boolean> & { note: string }`
  - `type ReviewInput = { input: EpisodeInput; claims: ReadyClaim[] }`
  - `reviewSchema(r: ReviewInput): object` (`reviews` array; `key` is an enum of the claim keys)
  - `reviewMessage(r: ReviewInput): string`
  - `parseReview(output: unknown): Verdict[]` (throws `Error('no reviews array')`)
  - `reviewAgent(version?: string, prompt?: Prompt): Promise<Agent<ReviewInput, Verdict[], Verdict[]>>`, id `'review'`. `store` writes nothing; it throws `Error('reviews do not match claims: <detail>')` unless the verdict keys equal the claim keys exactly once each, and returns the verdicts.
  - `type Scores = { episodes: number; drafted: number; filed: number; dropped: number; reviewed: number; errors: number; pass: number } & Record<Criterion, number>` — rates are fractions of `reviewed`, rounded to 3 decimals; `pass` is the share with all five true; rates are `null`-free (0 when `reviewed` is 0).
  - `scoreReviews(rows: { drafted: number; filed: number; dropped: number; verdicts: Verdict[] | null; error: boolean }[]): Scores` (one row per episode)

The criteria, as the prompt states them for each filed claim:
- `grounded`: everything in the statement is carried by the cited quotes and spans; dates may be worked out from Published.
- `faithful`: the statement keeps the speaker, meaning, direction and certainty of the source; it does not overstate.
- `entities`: `about` holds the claim's main subject and nothing it does not concern.
- `target`: `target` (and the prediction, when there is one) fits what the claim is about.
- `no_outlet`: the statement does not attribute the claim to the publication ("according to Cointelegraph", "Decrypt reports").
- `note`: one short reason when any criterion is false, else empty.

The message lists `Source:`, `Published:`, `Title:`, `Spans:` (`[ord] text`), `Candidate entities:` (`- id | name | type`), then `Claims:`, one block per claim: `key`, `statement`, `stance`, `target`, `prediction` (JSON or `none`), `about` (`id (name)` list), and each evidence line `[span] "quote" — speaker name or id or outlet, attribution`.

- [ ] **Step 1: Write the failing tests** in `test/review.test.ts` (pure, no database)

```ts
test('reviewMessage lists spans, candidates and each claim with its evidence', () => {
  const msg = reviewMessage(fixture);  // one span "[1] Powell said a rate cut is coming in March.", claim c1 about t:rates
  assert.ok(msg.includes('[1] Powell said a rate cut is coming in March.'));
  assert.ok(msg.includes('- t:rates | Interest rates | topic'));
  assert.ok(msg.includes('key: c1'));
  assert.ok(msg.includes('[1] "Powell said a rate cut is coming in March" — Powell, reported'));
});

test('review store rejects answers whose keys do not match the claims', async () => {
  const agent = await reviewAgent('v1', { version: 'v1', body: 'test' });
  const ok = verdict('c1');
  assert.deepEqual(await agent.store(null as any, '1', fixture, [ok]), [ok]);
  await assert.rejects(agent.store(null as any, '1', fixture, []), /reviews do not match claims/);
  await assert.rejects(agent.store(null as any, '1', fixture, [ok, ok]), /reviews do not match claims/);
  await assert.rejects(agent.store(null as any, '1', fixture, [verdict('c9')]), /reviews do not match claims/);
  assert.throws(() => parseReview({}), /no reviews array/);
});

test('scoreReviews rates each criterion over reviewed claims and counts episodes', () => {
  const s = scoreReviews([
    { drafted: 2, filed: 2, dropped: 0, error: false, verdicts: [verdict('c1'), verdict('c2', { no_outlet: false })] },
    { drafted: 1, filed: 0, dropped: 2, error: false, verdicts: null },
    { drafted: 0, filed: 0, dropped: 0, error: true, verdicts: null },
  ]);
  assert.deepEqual(s, { episodes: 3, drafted: 3, filed: 2, dropped: 2, reviewed: 2, errors: 1, pass: 0.5,
    grounded: 1, faithful: 1, entities: 1, target: 1, no_outlet: 0.5 });
  assert.equal(scoreReviews([]).pass, 0);
});
```

- [ ] **Step 2: Run them and confirm they fail.** `node --test test/review.test.ts` → module not found.
- [ ] **Step 3: Implement** `prompts/review/v1.md` and `src/pipeline/review.ts` (everything above except `reviewOnce`, which is Task 2), and widen `Subject.kind`.
- [ ] **Step 4: Run them and confirm they pass.** `node --test test/review.test.ts`
- [ ] **Step 5: Commit** `feat(review): review agent for arguments output and per-claim scores`

---

### Task 2: Review production arguments calls (`fiber review`)

**Files:**
- Modify: `src/pipeline/run.ts` (extract `loadEpisodeInput`), `src/pipeline/review.ts` (add `reviewClaims`, `reviewOnce`), `src/cli.ts`, `test/review.test.ts`

**Interfaces:**
- Produces:
  - `loadEpisodeInput(db: Db, episodeId: string): Promise<EpisodeInput>` in `src/pipeline/run.ts` — the per-episode body of `pendingEpisodes` (episode row, spans, candidates), which `pendingEpisodes` now calls.
  - `reviewClaims(db: Db, subject: Subject, input: EpisodeInput, draft: ArgumentsDraft, opts: { version?: string; run?: RunClaude; prompt?: Prompt }): Promise<{ verdicts: Verdict[] | null; error: string | null; cost_usd: number; called: boolean }>` — merges the draft with `mergeArguments`; when nothing is filed returns `{ verdicts: null, error: null, cost_usd: 0, called: false }` without a call; when `subject` already has a successful `review` call at `version`, returns its stored verdicts without a call; when it has 3 failed attempts, returns the last error without a call; else runs the agent.
  - `reviewOnce(db: Db, opts?: { limit?: number; run?: RunClaude; version?: string; prompt?: Prompt }): Promise<{ reviewed: number; calls: number; errors: number; scores: Scores; cost_usd: number }>`

`reviewOnce` samples the newest successful `arguments` calls with `subject_kind = 'episode'` that have at least one claim with that `call_id`, and no successful `review` call at `version` with `subject_kind = 'call'` and `subject_id = <call id>`, and fewer than 3 such review calls. Default `limit` 10. Input comes from `loadEpisodeInput(subject_id)`, the draft from `parseArguments(call.output)`. It prints one line per call: `review <source_id> <title 70> -> <n> claims, <pass>/<n> pass[, notes]` or `ERROR …`.

`ponytail:` the claims reviewed are re-derived by merging the stored draft against today's candidates; they differ from what was filed only if aliases changed since. Store the claim key on `claims` if that ever matters.

CLI: `fiber review [--limit N] [--prompt vN]` prints the summary and `Scores`. Add it to the usage line.

- [ ] **Step 1: Write the failing test** in `test/review.test.ts`, using the per-schema pattern and the `test/pipeline.test.ts` fixture. It runs `pipelineOnce` with the existing fake run (2 filed claims), then `reviewOnce` with a fake run that returns verdicts for `c1`, `c2` with `c2.no_outlet = false`:

```ts
test('reviewOnce reviews each filed arguments call once per review version', async () => {
  const first = await reviewOnce(db, { run: reviewRun, prompt });
  assert.equal(first.calls, 1);
  assert.deepEqual([first.scores.reviewed, first.scores.pass, first.scores.no_outlet], [2, 0.5, 0.5]);
  assert.equal((await reviewOnce(db, { run: reviewRun, prompt })).calls, 0, 'already reviewed');
  const row = (await db.query(`select step, subject_kind, prompt_version, jsonb_array_length(output->'reviews') as n from llm_calls where step = 'review'`)).rows;
  assert.deepEqual(row, [{ step: 'review', subject_kind: 'call', prompt_version: 'v1', n: 2 }]);
  assert.equal((await db.query(`select 1 from claims where status = 'live'`)).rowCount, 2, 'review edits nothing');
});

test('reviewOnce skips calls that filed nothing and stores a mismatched answer as an error', async () => {
  // fresh schema; pipelineOnce with a run whose only claim has an ungrounded quote → 0 filed
  assert.equal((await reviewOnce(db, { run: reviewRun, prompt })).calls, 0, 'nothing filed, nothing to review');
  // then pipelineOnce at v2 with the good run (2 filed), and a review run that answers only c1
  const r = await reviewOnce(db, { run: onlyC1, prompt });
  assert.deepEqual([r.calls, r.errors, r.scores.reviewed], [1, 1, 0]);
  assert.match((await db.query(`select error from llm_calls where step = 'review'`)).rows[0].error, /^store failed: reviews do not match claims/);
});
```

- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement** `loadEpisodeInput`, `reviewClaims`, `reviewOnce`, and the CLI command.
- [ ] **Step 4: Run `node --test test/review.test.ts test/pipeline.test.ts` and confirm both pass.**
- [ ] **Step 5: Commit** `feat(review): sample and review production arguments calls`

---

### Task 3: Eval sets and stored eval runs

**Files:**
- Create: `db/migrations/021_eval_runs.sql`, `src/pipeline/evals.ts`, `test/evals.test.ts`
- Modify: `src/cli.ts`

**Interfaces:**
- Produces:
  - Migration:
    ```sql
    create table eval_runs (
      id             bigserial primary key,
      stage          text not null,          -- 'arguments', 'review'; later 'noise', 'resolve'
      prompt_version text not null,          -- the stage prompt under test
      judge_version  text,                   -- review prompt that scored it; null when scored by code against labels
      set_hash       text not null,          -- first 12 hex of sha256 of the set file: runs compare only on the same set
      n              int not null,           -- examples in the set
      scores         jsonb not null,
      cost_usd       double precision not null,
      created_at     timestamptz not null default now()
    );
    create index eval_runs_stage on eval_runs (stage, created_at desc);
    ```
  - `type Label = Record<Criterion, boolean> & { by: string; note?: string }` (`by: 'model'` until a person checks it)
  - `type ArgumentsExample = { key: string; input: EpisodeInput; reference: ArgumentsDraft; ref_call_id: string; labels: Record<string, Label> }` (labels keyed by reference claim key, only for claims the reference files)
  - `type EvalSet<E> = { stage: string; created_at: string; examples: E[] }`
  - `readSet<E>(stage: string, dir?: URL): Promise<{ set: EvalSet<E>; hash: string }>` and `writeSet(stage, set, dir?)` for `eval/sets/<stage>.json`; dates in `input` revive to `Date` on read.
  - `seedArgumentsSet(db: Db, opts: { n?: number; run?: RunClaude; judge?: string; dir?: URL }): Promise<EvalSet<ArgumentsExample>>` — the newest `n` (default 25) episodes with a successful `arguments` v1 call, newest call each: frozen `loadEpisodeInput`, `reference` = that call's parsed output, labels seeded from `reviewClaims` on subject `{ kind: 'eval', id: 'review:<key>' }` with `by: 'model'`. Keeps existing examples and their labels (the set only grows).
  - `type EvalResult = { stage: string; prompt_version: string; judge_version: string | null; set_hash: string; n: number; scores: object; cost_usd: number; calls: number }`
  - `evalArguments(db, opts: { version: string; judge?: string; run?: RunClaude; dir?: URL }): Promise<EvalResult>` — per example: a successful `arguments` call on subject `{ kind: 'eval', id: 'arguments:<key>' }` at `version` is reused, else run with `evalArgumentsAgent(version)` (same id, prompt, schema, message and parse as `argumentsAgent`; its `store` only runs `mergeArguments` and sets `llm_calls.dropped`). Then `reviewClaims` on subject `{ kind: 'call', id: <that call id> }`. Scores are `scoreReviews` over all examples. Inserts one `eval_runs` row.
  - `evalReview(db, opts: { version: string; run?: RunClaude; dir?: URL }): Promise<EvalResult>` — the review prompt's agreement with people: `reviewClaims` on each example's `reference` (subject `review:<key>`), compared with labels whose `by !== 'model'`. Scores: `{ labeled, agree, false_pass, false_fail } & Record<Criterion, number>` — `agree` is the share of labeled claims where all five verdicts match, `false_pass` the count where review passes a claim a person failed, each criterion its agreement rate. Stage `'review'`, `prompt_version` = review version, `judge_version` null. With no human labels it stores `labeled: 0` and the CLI says so.
  - `STAGE_EVALS: Record<string, (db: Db, opts: { version: string; judge?: string; run?: RunClaude }) => Promise<EvalResult>>` = `{ arguments: evalArguments, review: evalReview }`

CLI:
- `fiber review-set arguments [--n N]` writes `eval/sets/arguments.json` and prints examples, reference claims, and how many labels a person has checked.
- `fiber review-eval <stage> --prompt vN [--judge vN]` runs `STAGE_EVALS[stage]` and prints the scores next to the latest stored run of the same stage and set for each other prompt version (one row per version), so v1 and v2 read side by side.

- [ ] **Step 1: Write the failing tests** in `test/evals.test.ts` (per-schema database; set files in a temp dir under the scratch `os.tmpdir()`; fake runs that answer by `req.system`: arguments prompt → the draft of `test/pipeline.test.ts`, review prompt → verdicts for every key in the schema enum, with `no_outlet` false for `c2`)

```ts
test('evalArguments scores a prompt version on the set, caches calls, and never touches the graph', async () => {
  const first = await evalArguments(db, { version: 'v1', run, dir });
  assert.equal(first.calls, 2, 'one arguments call and one review call');
  assert.deepEqual(pick(first.scores, 'episodes', 'drafted', 'filed', 'reviewed', 'pass'), { episodes: 1, drafted: 3, filed: 2, reviewed: 2, pass: 0.5 });
  const again = await evalArguments(db, { version: 'v1', run, dir });
  assert.equal(again.calls, 0);
  assert.deepEqual(again.scores, first.scores);
  assert.equal((await db.query('select count(*)::int as n from eval_runs')).rows[0].n, 2);
  assert.equal((await db.query('select 1 from claims union all select 1 from edges')).rowCount, 0);
  assert.deepEqual((await db.query(`select subject_kind, subject_id from llm_calls where step = 'arguments'`)).rows, [{ subject_kind: 'eval', subject_id: 'arguments:e1' }]);
});

test('evalReview measures agreement only on labels a person checked', async () => {
  // set with labels c1 { all true, by: 'theo' }, c2 { all true, by: 'model' }
  const r = await evalReview(db, { version: 'v1', run, dir });
  assert.deepEqual(pick(r.scores, 'labeled', 'agree', 'false_pass'), { labeled: 1, agree: 1, false_pass: 0 });
});

test('readSet revives dates and hashes the file', async () => {
  const { set, hash } = await readSet('arguments', dir);
  assert.ok(set.examples[0].input.spans[0].said_at instanceof Date);
  assert.match(hash, /^[0-9a-f]{12}$/);
});
```

Plus one `seedArgumentsSet` test: after `pipelineOnce` on the fixture, the seed writes one example whose `reference` equals the stored output and whose labels have `by: 'model'`; a second seed with an edited label keeps the edit.

- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement** the migration, `src/pipeline/evals.ts` and both CLI commands.
- [ ] **Step 4: Run `pnpm test` and confirm the whole suite passes.**
- [ ] **Step 5: Commit** `feat(eval): frozen per-stage eval sets and stored eval runs`

---

### Task 4: Arguments prompt v2 (candidate, not promoted)

**Files:**
- Create: `prompts/arguments/v2.md`

Copy v1 and change only:
- The `statement` rule: never attribute the claim to the publication or outlet ("according to Cointelegraph", "Decrypt reports"). Name the speaker when there is one; when the outlet states it on its own authority, state the fact plainly.
- The worked example also gives each claim's `stance` and `target`: c1 stance `neutral`, target `rates`, prediction event with `resolves_if` "The Federal Reserve lowers its policy rate by 2027-03-31", target_time `2027-03-31`; c2 stance `neutral`, target `inflation`, prediction null.

`ARGUMENTS_PROMPT` stays `'v1'`.

- [ ] **Step 1: Write `prompts/arguments/v2.md`.**
- [ ] **Step 2: Check it loads:** `node -e "import('./src/agent.ts').then(m => m.loadPrompt('arguments', 'v2')).then(p => console.log(p.body.length))"` prints a length.
- [ ] **Step 3: Commit** `feat(prompts): arguments v2 candidate without outlet attribution`

---

### Task 5: Review on `/monitor`

**Files:**
- Modify: `web/lib/monitor.ts`, `web/app/monitor/page.tsx`, `web/components/PipelineFlow.tsx`

**Interfaces:**
- `monitor.ts` produces:
  - `type ReviewRow = { stage: string; version: string; judge: string; calls: number; reviewed: number; pass: number; grounded: number; faithful: number; entities: number; target: number; no_outlet: number; lastAt: string | null }` — production reviews only (`review` calls with `subject_kind = 'call'` joined to the reviewed call with `subject_kind = 'episode'`), grouped by reviewed step, its prompt version, and the review prompt version. Rates over `jsonb_array_elements(output->'reviews')`.
  - `type EvalRunRow = { id: string; at: string; stage: string; version: string; judge: string | null; set: string; n: number; scores: Record<string, number>; cost: number }` — latest 20 `eval_runs`.
  - `Monitor` gains `reviews: ReviewRow[]` and `evals: EvalRunRow[]`; `COUNTS` gains `reviewed` (claims reviewed), `review_pass` (claims passing all five), `review_errors`, `last_review_at`.
  - Production-only filters: `drafted`, `drafted_day`, `drops`, `drops_day`, the drop-reasons query and `last_call_at` add `subject_kind = 'episode'` (`last_call_at` also `step = 'arguments'`), so eval and review calls do not inflate the arguments node.
- `PipelineFlow.tsx`: only the `review` node changes: `tone` `warn` when `review_errors` > 0, else `live`; `status` `live` or `<n> failed reviews`; `detail` `<reviewed> reviewed · <pass>% pass`; `lastAt` `last_review_at`. Its edge to `publish` becomes `live` with label `<reviewed> reviewed`. No other node or edge changes.
- `page.tsx`: a "Review scores" section (production rows: agent, prompt, judge, claims reviewed, pass and each criterion as a percent, last review) and an "Eval runs" section (when, stage, prompt, judge, set hash, examples, pass or agree, each criterion, cost). Rates below 0.8 show in `text-warn`.

- [ ] **Step 1: Implement the three files.**
- [ ] **Step 2: Typecheck:** `pnpm --dir web exec tsc --noEmit` → no errors. Run `pnpm --dir web test` → pass.
- [ ] **Step 3: Render:** `pnpm --dir web dev`, open `/monitor` against the dev database after Task 6's runs, confirm the review node is green with counts and both tables show rows; screenshot for the report.
- [ ] **Step 4: Commit** `feat(monitor): review node live, review scores and eval runs`

---

### Task 6: Real runs and the labeled set

Run on the dev database with the real model (`node src/cli.ts`, no `--env-file`):

- [ ] **Step 1:** `node src/cli.ts migrate`
- [ ] **Step 2:** `node src/cli.ts review-set arguments --n 25` → writes `eval/sets/arguments.json` (today the dev database has 20 episodes with a successful v1 call and 29 live claims, so the set starts at about 20 examples and 29 reference claims; it grows as more articles are processed).
- [ ] **Step 3:** `node src/cli.ts review-eval arguments --prompt v1` and `--prompt v2`.
- [ ] **Step 4:** `node src/cli.ts review --limit 10` (production sample, feeds the monitor's review row).
- [ ] **Step 5:** Commit `eval/sets/arguments.json` with `chore(eval): arguments eval set seeded from v1, labels unchecked`.
- [ ] **Step 6 (person, by hand):** go through `labels` in `eval/sets/arguments.json`, correct each verdict, set `by` to your name, then `node src/cli.ts review-eval review --prompt v1` for the judge's agreement. Until then, the v1/v2 numbers are the review agent's judgement and the report says so.

---

## Not in this plan

- Incidents and lessons from review (spec: "files incidents and lessons"). They need `memories` (phase 7). Review notes are kept in its call output for then.
- Eval sets for noise (2) and resolution (3). Their branches add `eval/sets/<stage>.json` and a `STAGE_EVALS` entry.
- Promotion of arguments v2. A person decides from the eval table.
