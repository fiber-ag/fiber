# LLM cost reduction: stretch the Claude plan

Date: 2026-12-12. Status: approved 2026-12-12; amended during planning (see Amendments).

## Intent

Fiber's pipeline runs every LLM call through the `claude` CLI on prod with an OAuth token, so the Claude subscription pays, and the subscription's usage limits are being hit. The goal is to do the same work for less usage, so the same plan lasts. Money is not the measure; plan usage is. We use the CLI-reported API-equivalent cost (`llm_calls.usage->>'cost_usd'`) as the proxy for plan usage, on the assumption that limits weigh models roughly by API price (Sonnet about 20x Haiku). That assumption is unverified.

## Baseline (prod, 3 days to 2026-12-12, read-only query on `llm_calls`)

| Step | Model | Calls | Avg cache write | Avg cache read | Avg out | Cost $ |
|---|---|---|---|---|---|---|
| arguments | sonnet | 2,196 | 4,407 | 5,602 | 621 | 39.06 |
| verdict | haiku | 359 | 7,243 | 29,455 | 842 | 20.02 |
| resolve | sonnet | 3,741 | 1,255 | 979 | 164 | 18.24 |
| review | sonnet | 1,914 | 2,067 | 2,409 | 377 | 17.73 |
| story-brief | sonnet | 231 | 4,779 | 2,660 | 974 | 5.07 |
| clean | sonnet | 480 | 1,176 | 1,922 | 238 | 2.65 |
| 11 other steps | haiku | ~15,700 | | | | ~5.2 |
| **Total** | | | | | | **~108** |

## Goals

- Cut API-equivalent cost by at least 40%, measured per ingested item and per claim written (not per day: the baseline window includes the 2026-12-10 wipe, reseed and regrade, so raw daily volume is not comparable).
- No quality regression a user would notice: claims extracted, merges made, review verdicts.
- Report before/after: cost per step per day, cost per claim written, calls per claim, and latency (the README Performance tables via `scripts/metrics.ts`).

## Non-goals

- Moving to API billing or the Batch API (needs an API key; the plan is OAuth).
- Changing what Fiber extracts or shows.
- Speed work on `pendingPairs` (separate, commit `88ad54c`).

## Anti-goals

- Saving usage by silently dropping claims, merges or verdicts. A cut that lowers eval scores beyond the tolerance below is a failure even if cost falls.
- Making the live broadcast path slower than today's p50 ingested → claim (2.3 min).

## Constraints

- Prod runs via CLI (`runOnce` in `src/llm.ts`); every change must work on the CLI path. The CLI caches the whole prompt including the per-call message.
- Each step's prompt version is recorded in `llm_calls.prompt_version`; any prompt or packing change bumps it so before/after is separable.
- Deploys go through `deploy.yml` on push to main and need the owner's go-ahead.
- Loops must stay idempotent and crash-safe (README Architecture).

## Approaches considered

1. **Right-size models.** Move Sonnet steps to Haiku where an eval shows parity. Small diff, eval is the cost.
2. **Pack several items per call.** Amortize the fixed prompt and the per-call cache write across items. `src/batch.ts` is the precedent for extraction.
3. **Make fewer calls.** Find calls that need not happen (resolve pairs SQL can rule out, verdict's tool turns and web searches, retries).

**Chosen: all three, in that order.** 1 is cheapest per unit saved; 2 targets the largest single step; 3 then mops up what still looks wasteful, starting with verdict.

## Design

### Phase 0: measurement lever

A script (extend `scripts/metrics.ts` or add `scripts/cost-report.ts`) that prints, for a window: cost, calls and avg tokens per step and model; cost per claim written; calls per claim. It also prints raw tokens per step (input, cache write, cache read, output, split by model) and call counts, because whether plan limits weigh by price, tokens or messages is unknown. Phase 1 mainly lowers the price-weighted number; Phases 2 and 3 lower all three. The report shows all three so a win on one is not mistaken for a win on the plan (builder's call, since the plan meter cannot be read programmatically). Baseline: the cleanest 3 days of prod traffic not overlapping the 12-10 backfill, chosen by the script's per-day item counts. Run it on prod now for the baseline and after each deploy. All reported numbers come from this script.

### Phase 1: models

Candidates: resolve, review, clean, story-brief (Sonnet, ~$44 of 3 days). `arguments` stays Sonnet.

For each, run old vs new on a fixed set and compare:
- review: existing `fiber review-eval` set.
- resolve, clean, story-brief: no eval set exists. Build one per step from recent prod `llm_calls` inputs (about 100 each), with Sonnet's recorded output as the reference. Measure agreement on the decision fields (resolve: verdict `same | re_report | different`; the bar applies to the merge decision, `different` vs not, since both `same` and `re_report` merge; the three-way agreement is reported alongside; clean: the edit decision; story-brief: judged by reading a sample of 20 side by side).

Every eval set here, including `eval/sets/arguments.json` (all 29 labels `by: model`), measures agreement with Sonnet, not ground truth. Disagreements are read by hand by the builder, and a sample of them is quoted in the PR so the owner can check the judgement.

Tolerance: a step moves to Haiku if agreement with Sonnet is at least 90% on decision fields and disagreements, read by hand, are not mostly Haiku errors. Otherwise it stays on Sonnet, or gets thinking turned off on Sonnet if that passes the same bar.

### Phase 2: packing

- `arguments`: pack up to N episodes per call (N picked by eval, start at 3), same routing guard as `routeBatch` (a claim only keeps its own episode's spans and candidates). Live stream windows stay single per call when packing would delay them; packing only takes what is already queued, never waits to fill.
- `review`: pack several claims per call if review stayed on Sonnet or still costs meaningfully after Phase 1.
- `resolve`: group pending pairs by claim so one call judges one claim against its candidates.

Each packed step is evalled against its unpacked version on the existing `eval/sets/arguments.json` (via `fiber eval`) or the Phase 1 sets, same tolerance.

### Phase 3: fewer calls

- `verdict`: explain why a Haiku call averages $0.056 (expected: web search fees and tool turns re-reading a ~30k-token context). Cap searches and turns, or trim context, if verdicts hold on a sample.
- Census of calls that produce nothing: errored-then-retried calls, resolve pairs judged unrelated by trigram score extremes, avatar retries. Cut only what the numbers justify.

### Delivery

One PR per phase, each with its eval results in the description. Each PR is deployed only after the owner says go. After each deploy, wait at least 24 h of prod traffic, then run the cost report and `scripts/metrics.ts` and compare with the baseline at the same window length.

### Final report to the owner

Before vs after per step: calls, cost per day, cost per claim; eval scores per changed step; latency tables; what was tried and rejected.

## Left to the builder

- Exact pack size N per step, chosen by eval.
- Whether the cost report is a new script or a mode of `scripts/metrics.ts`.
- How to sample eval sets from prod (read-only queries, stored under `eval/sets/`).

## Amendments (planning, 2026-12-12)

- Phase 1 compares models by shadowing prod calls (`FIBER_SHADOW_<STEP>` runs Haiku beside Sonnet and logs both), not by replaying stored inputs. Replay cannot rebuild each step's per-input schema from `llm_calls`, and shadowing measures real prod traffic. The bar is unchanged.
- The Sonnet-with-thinking-off fallback is dropped: it is one more config axis for a case that may not arise. Add it if a step misses the Haiku bar by a small margin.
- `review` packing is dropped: review already judges all claims of an episode in one call.
- `arguments` packing and `resolve` grouping are gated on measurement (see plan). In `arguments` the per-call cache write tracks message size, which packing does not shrink, so the gain may be small.
