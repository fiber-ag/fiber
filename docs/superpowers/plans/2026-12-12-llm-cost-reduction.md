# LLM Cost Reduction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Do the same pipeline work for at least 40% less API-equivalent cost per ingested item, so the OAuth Claude plan lasts longer.

**Architecture:** Measure first: extend `fiber cost` with windows, per-item and per-claim figures. Pick models from prod evidence, not replays: `runAgent` can shadow any step with a second model and log both answers, and a report scores how often they agree. Models then flip per step through an env override, with no code deploy. Packing `arguments` and grouping `resolve` are built only if a measurement says they pay. Verdict gets investigated, then capped.

**Tech Stack:** TypeScript on Node 26 (`node --test`), Postgres, the `claude` CLI (`src/llm.ts` `runOnce`).

**Spec:** `docs/superpowers/specs/2026-12-12-llm-cost-reduction-design.md`

## Global Constraints

- Every change works on the CLI path (`runOnce`); prod has `CLAUDE_CODE_OAUTH_TOKEN`, no API key.
- Any prompt or packing change bumps that step's prompt version, so before and after can be told apart in `llm_calls.prompt_version`.
- Model swap bar: at least 90% agreement with Sonnet on the decision field, and the hand-read disagreements are not mostly Haiku errors.
- `arguments` stays on Sonnet.
- Live stream windows are never held back to fill a pack.
- Deploys go through `deploy.yml` on a merge to main, and only after the owner says go. Prod env edits (`~/fiber/.env` on fiber-prod) also need the owner's go.
- Stage explicit files only (`git add <paths>`), never `git add -A`.
- Every reported number comes from `fiber cost` or `scripts/metrics.ts` run on prod. Compare per ingested item and per claim, never per day: the baseline window includes the 2026-12-10 wipe, reseed and backfill.

## Review Focus

1. The shadow call fails or times out while the main call succeeds. The main result must still be stored, and a shadow failure must not count as a disagreement. Test in Task 2.
2. A shadow row lands in `llm_calls` with the same step name. Every cost figure must leave it out, or the shadow run looks like a cost increase. Test in Task 1.
3. A model override names an unknown model (`FIBER_MODEL_RESOLVE=opus`). It must throw at startup rather than silently fall back to Sonnet. Test in Task 2.
4. A step id contains a hyphen (`story-brief`). Its env name is `FIBER_MODEL_STORY_BRIEF`. Test in Task 2.
5. A window that has no ingested items or no claims divides by zero. Print `-`, not `Infinity` or `NaN`. Test in Task 1.

---

### Task 1: `fiber cost` with windows, per-item and per-claim figures, shadow rows excluded

**Files:**
- Create: `src/cost-report.ts`
- Modify: `src/cli.ts:274-320` (the `cost` function and the `case 'cost'` at :605)
- Test: `test/cost-report.test.ts`

**Interfaces:**
- Produces: `costReport(db: Db, w: { from: Date; to: Date }): Promise<CostReport>`
- `type CostRow = { step: string; model: string; calls: number; errors: number; cost: number; fresh: number; cache_write: number; cache_read: number; output: number }`
- `type CostReport = { from: Date; to: Date; rows: CostRow[]; shadow: CostRow[]; items: number; claims: number; total: number; per_item: number | null; per_claim: number | null; calls_per_claim: number | null }`
- A shadow row is `llm_calls.context ? 'shadow_of'` (written by Task 2).

- [ ] **Step 1: Write the failing test**

```ts
test('cost report splits shadow calls out and normalizes by items and claims', () => withSchema('cost_report', async (db) => {
  // Seed: 2 resolve calls on sonnet at $0.01, 1 shadow resolve call on haiku at $0.001 (context {"shadow_of":"1"}),
  // 4 items ingested inside the window, 2 claims created inside it, 1 llm_call outside the window at $5.
  const r = await costReport(db, { from, to });
  assert.deepEqual(r.rows.map((x) => [x.step, x.model, x.calls]), [['resolve', 'claude-sonnet-5-5', 2]]);
  assert.deepEqual(r.shadow.map((x) => [x.step, x.model, x.calls]), [['resolve', 'claude-haiku-5-5', 1]]);
  assert.equal(r.total, 0.02);
  assert.equal(r.per_item, 0.005);
  assert.equal(r.per_claim, 0.01);
  assert.equal(r.calls_per_claim, 1);
}));

test('an empty window reports null ratios, not Infinity', () => withSchema('cost_empty', async (db) => {
  const r = await costReport(db, { from, to });
  assert.equal(r.per_item, null);
  assert.equal(r.per_claim, null);
}));
```

- [ ] **Step 2: Run it and see it fail**

Run: `node --test test/cost-report.test.ts`
Expected: FAIL, cannot find module `../src/cost-report.ts`.

- [ ] **Step 3: Implement `costReport` in `src/cost-report.ts`**

Move the token-sum query out of `cli.ts` `cost()`. Filter by `created_at >= from and created_at < to`, then split on `context ? 'shadow_of'`. Items come from `items.ingested_at` and claims from `claims.created_at`, in the same window. Ratios are `null` when the divisor is 0.

- [ ] **Step 4: Point the CLI at it**

`fiber cost [--hours N | --from ISO --to ISO]` prints the existing per-step table from `rows`. It also prints a shadow table when `shadow` is non-empty, and one summary line: `total $X | items N | claims N | $/item | $/claim | calls/claim`. Keep the existing gate and triage line as it is.

- [ ] **Step 5: Run the tests**

Run: `node --test test/cost-report.test.ts test/cost.test.ts`
Expected: PASS.

- [ ] **Step 6: Record the baseline**

Run on prod: `pnpm ssh 'cd ~/fiber && node --env-file=.env src/cli.ts cost --from <D> --to <D+3d>'`. Pick D as the first 3-day window after the 2026-12-10 backfill in which daily `items` counts are within 25% of each other (query `items` grouped by day first). Paste the output into the PR description under "Baseline".

- [ ] **Step 7: Commit**

```bash
git add src/cost-report.ts src/cli.ts test/cost-report.test.ts
git commit -m "feat(cost): windowed cost report per item and per claim, shadow calls apart"
```

### Task 2: Per-step model override and shadow calls in `runAgent`

**Files:**
- Modify: `src/agent.ts:54-90` (`runAgent`, `insertCall`)
- Test: `test/agent.test.ts`

**Interfaces:**
- Produces: `stepModel(id: string, fallback: Model | undefined, env?: NodeJS.ProcessEnv): Model | undefined` reads `FIBER_MODEL_<ID>` (id uppercased, `-` replaced by `_`). It throws `unknown model <v> in FIBER_MODEL_<ID>` for anything other than `sonnet` or `haiku`.
- Produces: `shadowModel(id: string, env?: NodeJS.ProcessEnv): Model | null` reads `FIBER_SHADOW_<ID>` with the same rules.
- A shadow row has the main call's `step`, `prompt_version`, `subject_kind`, `subject_id` and `input`. Its `context` is `{"shadow_of": "<main call id>"}`. `store` never runs for it.

- [ ] **Step 1: Write the failing tests**

```ts
test('FIBER_MODEL_<STEP> overrides the agent model; hyphens become underscores', () => {
  assert.equal(stepModel('story-brief', 'sonnet', { FIBER_MODEL_STORY_BRIEF: 'haiku' }), 'haiku');
  assert.equal(stepModel('resolve', 'sonnet', {}), 'sonnet');
  assert.throws(() => stepModel('resolve', 'sonnet', { FIBER_MODEL_RESOLVE: 'opus' }), /unknown model opus in FIBER_MODEL_RESOLVE/);
});

test('a shadow call runs beside the main call, is logged with shadow_of, and never stores', () => withSchema('agent_shadow', async (db) => {
  // run stub: returns { verdict: 'same' } for sonnet and { verdict: 'different' } for haiku; FIBER_SHADOW_RESOLVE=haiku.
  // agent stub: id 'resolve', store increments a counter.
  // Expect: one stored result, two llm_calls rows; the haiku row has context.shadow_of = main callId and output verdict 'different'.
}));

test('a failing shadow call leaves the main call stored and logs the shadow error', () => withSchema('agent_shadow_err', async (db) => {
  // run stub throws for haiku. Expect: result is not null, the shadow row has error set and output null.
}));
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test test/agent.test.ts`
Expected: FAIL, `stepModel` is not exported.

- [ ] **Step 3: Implement**

`runAgent` uses `stepModel(agent.id, agent.model)` for the main request. When `shadowModel(agent.id)` is set, it starts a second `run({...req, model: shadow})` at the same time (`Promise.allSettled` beside the main call). The shadow is written in its own insert after the main transaction, with `parse` applied and errors caught. No `store`. Thread `env` through as an optional last argument only if the tests need it; otherwise read `process.env`.

- [ ] **Step 4: Run the tests**

Run: `node --test test/agent.test.ts && pnpm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/agent.ts test/agent.test.ts
git commit -m "feat(agent): per-step model override and shadow calls through env"
```

### Task 3: Shadow agreement report

**Files:**
- Create: `src/shadow-report.ts`, `scripts/shadow-report.ts`
- Test: `test/shadow-report.test.ts`

**Interfaces:**
- Consumes: shadow rows from Task 2.
- Produces: `DECISIONS: Record<string, (output: any) => string>`, which maps a step to the value that must agree:
  - `resolve`: `o.verdict === 'different' ? 'no-merge' : 'merge'` (the bar). The three-way verdict is reported beside it.
  - `review`: the sorted keys of the reviews that fail (`passes(v) === false`), joined with `,`.
  - `clean`: the sorted `edit` names of `o.edits`, joined with `,`.
  - `story-brief`: no decision. The report dumps 20 pairs to `eval/runs/shadow-story-brief.md` for reading.
- Produces: `agreement(step: string, pairs: { main: unknown; shadow: unknown }[]): { n: number; agree: number; rate: number; disagreements: number[] }`. Pairs whose shadow row has an error are left out of `n`.
- Script: `node --env-file=.env scripts/shadow-report.ts [hours=24]` prints one line per step: `step | n | agree % | shadow $ | main $`. It writes every disagreement (input excerpt, both outputs) to `eval/runs/shadow-<step>.md`.

- [ ] **Step 1: Write the failing test**

```ts
test('resolve agreement is on merge or not: same vs re_report agrees, same vs different does not', () => {
  const r = agreement('resolve', [
    { main: { verdict: 'same' }, shadow: { verdict: 're_report' } },
    { main: { verdict: 'same' }, shadow: { verdict: 'different' } },
    { main: { verdict: 'different' }, shadow: null },
  ]);
  assert.deepEqual(r, { n: 2, agree: 1, rate: 0.5, disagreements: [1] });
});

test('clean agreement ignores edit order', () => {
  const e = (...xs: string[]) => ({ edits: xs.map((edit) => ({ edit })) });
  assert.equal(agreement('clean', [{ main: e('retract_edge', 'add_alias'), shadow: e('add_alias', 'retract_edge') }]).rate, 1);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `node --test test/shadow-report.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `DECISIONS` and `agreement` in `src/shadow-report.ts`, and the script in `scripts/shadow-report.ts`**

The script joins each shadow row to its main row on `context->>'shadow_of' = main.id::text`.

- [ ] **Step 4: Run the tests**

Run: `node --test test/shadow-report.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit, then open PR 1 (Tasks 1 to 3)**

```bash
git add src/shadow-report.ts scripts/shadow-report.ts test/shadow-report.test.ts
git commit -m "feat(eval): score shadow-model agreement per step from prod calls"
```

The PR description carries the baseline from Task 1 Step 6.

### Task 4: Shadow on prod, decide models, flip

No code. Each line is an operator action.

- [ ] **Step 1:** Ask the owner to merge and deploy PR 1. Wait for the go.
- [ ] **Step 2:** With the owner's go, add `FIBER_SHADOW_RESOLVE=haiku`, `FIBER_SHADOW_REVIEW=haiku`, `FIBER_SHADOW_CLEAN=haiku` and `FIBER_SHADOW_STORY_BRIEF=haiku` to `~/fiber/.env` on fiber-prod. Restart the pipeline unit. Expected cost of the shadow run is about 5% extra (Haiku), shown in the shadow table of `fiber cost`.
- [ ] **Step 3:** After 24 h, run `scripts/shadow-report.ts 24` on prod. Expect at least 100 pairs per step. Wait longer for any step under 100.
- [ ] **Step 4:** Read every disagreement file. For each step, record the agreement rate, and whether the disagreements are mostly Haiku errors, mostly Sonnet errors or mixed. Read 20 story-brief pairs.
- [ ] **Step 5:** Each step that meets the bar gets `FIBER_MODEL_<STEP>=haiku`, and its shadow is removed. Each step that misses stays on Sonnet. Report the table and sample disagreements to the owner and get a go before editing the prod env.
- [ ] **Step 6:** After 24 h on the new models, run `fiber cost` for that window and compare $/item and $/claim with the baseline.

### Task 5: Pack `arguments` episodes, only if a measurement says it pays

**Gate.** Run `fiber review-eval review --prompt v6` on the existing set (`eval/sets/arguments.json`) twice: as today, and packed 3 per call using a throwaway branch of Step 3. Keep going only if the packed run costs at least 15% less per episode AND review scores fall by no more than 2 points. Otherwise mark this task `skip: <measured numbers>` and stop. The reason to doubt it is that the per-call cache write (about 4.4k tokens) follows the message, which packing does not shrink.

**Files:**
- Modify: `src/pipeline/run.ts:192-260` (`argue`, the episode loop; windows untouched)
- Modify: `src/pipeline/arguments.ts` (packed message and schema)
- Create: `prompts/arguments/v7-pack.md` (v6 plus how to read numbered episodes)
- Test: `test/arguments.test.ts`

**Interfaces:**
- Produces: `packedArgumentsAgent(version: string): Promise<Agent<EpisodeInput[], ArgumentsDraft[], Filed[]>>`. The output schema is `{ episodes: [{ index, ...ArgumentsDraft }] }`. `store` files each draft through the existing single-episode filing, using that episode's own spans and candidates only (the `routeBatch` rule from `src/batch.ts`). Each draft is then logged as its own `llm_calls` row with subject `episode:<id>` and `context.pack = <pack call id>`, so per-episode latency and the existing metrics joins still work.
- Pack only what `pendingEpisodes` already returned. Never wait to fill. Pack size is `FIBER_ARGUMENTS_PACK` (default 3; 1 means off).

- [ ] **Step 1: Write the failing test:** an output that files a claim with episode 1's span index under episode 0 drops that claim. Two episodes produce two filed results.
- [ ] **Step 2: Run it** with `node --test test/arguments.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `packedArgumentsAgent` and the run loop change.
- [ ] **Step 4: Run the tests** with `pnpm test`. Expected: PASS. Rerun the gate eval and paste both runs into the PR.
- [ ] **Step 5: Commit**, staging the files above. PR 2. Deploy only on the owner's go, then measure as in Task 4 Step 6.

### Task 6: Group `resolve` pairs by claim, only if resolve stayed on Sonnet

**Gate.** Skip with `skip: resolve on haiku, $X/day left` if Task 4 moved resolve to Haiku and resolve now costs under $1 a day.

**Files:**
- Modify: `src/pipeline/resolve.ts:217-245` (`resolveAgent`), and the pass loop that walks `pendingPairs`
- Create: `prompts/resolve/<next version>.md`
- Test: `test/resolve.test.ts`

**Interfaces:**
- Produces: `resolveGroupAgent(version): Agent<[ClaimCard, ClaimCard[]], Verdict & { against: string }[], Resolved[]>`. It sends one newer claim with up to 5 older candidates, and gets one verdict per candidate id. `store` applies `checkPair` and `mergePair` per verdict in the order given. It stops merging once the newer claim is no longer live.

- [ ] **Step 1: Write the failing test:** a group of 3 candidates with verdicts `same`, `different`, `same` merges the first. For the third, it records `dropped` with `claim <id> no longer live`, matching today's per-pair behaviour.
- [ ] **Steps 2 to 5:** Run, implement, test, commit. Evaluate grouped against per-pair with the Task 3 report: put `FIBER_SHADOW_RESOLVE` on the old per-pair path for 24 h. PR 3, owner's go to deploy.

### Task 7: Verdict cost

**Files:**
- Modify: `src/verdicts/run.ts:108-130`, `prompts/verdict/<next version>.md`

- [ ] **Step 1: Explain the number.** On prod, take 20 recent verdict calls. For each, compare `usage` tokens priced at Haiku rates with `usage->>'cost_usd'`. The difference is web search fees at $0.01 each. The deliverable is a table of turns and searches per call, and the share of cost that is search fees.
- [ ] **Step 2:** If search fees are most of the cost, add a search budget to the prompt ("at most 2 searches") and lower `maxToolTurns` from 8 to 4. Bump `VERDICT_PROMPT`.
- [ ] **Step 3:** Shadow-free check. Rerun the new prompt on the same 20 claims through `runAgent` with a no-op store. Verdicts that differ from the old ones must be at most 2 of 20, each read by hand.
- [ ] **Step 4:** Run `pnpm test`, commit `src/verdicts/run.ts` and the prompt file, then PR 4 with the table. Deploy on the owner's go.

### Task 8: Final report to the owner

- [ ] **Step 1:** Run `fiber cost` on prod for a 3-day window after the last deploy, and `scripts/metrics.ts 3`.
- [ ] **Step 2:** Write the report as a published artifact page. It covers before and after per step (calls, $/day, $/item, $/claim, raw tokens by model), agreement rates and sample disagreements per changed step, the latency tables, and each gated task's skip reason with its numbers.
- [ ] **Step 3:** Update the README Performance section with the new numbers and the commit they came from. Commit `README.md`.
