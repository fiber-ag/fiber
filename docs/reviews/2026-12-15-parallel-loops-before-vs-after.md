# Before vs After: Parallel Agent Loops and Cost Optimization

Date: 2026-12-15.
Baseline: `9fa26c6` (running on prod `fiber-prod`).
Updated branch: `290a606` plus review fixes applied on local `main`.

## Summary

The updated pipeline keeps all production features active (including `resolve` and `clean` on Sonnet, hourly `verdicts`, per-claim stale-prompt guarding on `stories`, and a sampled non-prediction `review` pass for `clean`), decouples the monolithic serial loop into five independent loops sized for the 2 vCPU / 7.8 GB prod host, and cuts estimated daily LLM spend by **~30% ($70.70/day to ~$49/day, inferred from 24h prod replays)** with **0% measured merge loss**.

## Architecture and latency (before vs after)

| Dimension | Before (`9fa26c6`, prod) | Initial `290a606` | Final (after review fixes) |
|---|---|---|---|
| Loop topology | 1 serial loop (`gate` -> `articles` -> `videos` -> `resolve` -> `stories`) | 5 independent loops | 5 independent loops (`gate`, `articles`, `videos`, `resolve`, `stories`) |
| Video start latency under backlog | Blocked until full article + X + gate queue drains | Independent `videos` loop (10s poll) | Independent `videos` loop (10s poll) |
| Cross-video concurrency | 1 video at a time (`for` loop) | 4 videos in parallel | 2 videos in parallel (ordered per video via `eachConcurrent`) |
| Stream box vision (`video-namer.ts`) | Serial `thumbnail` then up to 8 serial `readCard` calls | Parallel `thumbnail` + `cards` (c=4) | Parallel `thumbnail` + `cards` (c=4) |
| Peak concurrent LLM calls | ~6 | Up to 24 (OOM / 5h-cap risk on 2 vCPU box) | ~10 (`gate: 3`, `articles: 2`, `videos: 2`, `resolve: 2`, `stories: 1`) |
| `stories` prompt-bump guard | `holdForArguments` enabled | Missing (regression) | `holdForArguments` restored (`--max-age-days 7`) |
| Dead `classify` 60s loop | Running (0 work) | Removed | Removed |

## Quality and feature parity (before vs after)

| Step | Before (`9fa26c6`) | Initial `290a606` | Final (after review fixes) | Evidence |
|---|---|---|---|---|
| `resolve` | Sonnet, no SQL pre-filter | Haiku + SQL pre-filter | **Sonnet + SQL pre-filter** | Measured 24h prod replay: filter cuts 50.3% of calls (2,582 / 5,129) with **0 of 614 real merges lost** (all 443 filtered `re_report`/`same` proposals were already dropped by `checkPair`). Reverting to Sonnet avoids Haiku's 176 missed merges from the 12-14 shadow trial. |
| `clean` | Sonnet, hourly | Haiku, removed from `start.ts` | **Sonnet, hourly** | Preserves Sonnet quality ($0.78/day on prod) and avoids Haiku's over-reextraction from the 12-14 shadow trial. |
| `review` | Sonnet, hourly, 100% of calls | Removed from `start.ts` | **Sonnet, hourly, `--predictions-only`** | Measured 24h prod replay: 657 of 916 review calls (69.3% of spend, $8.02/day) had zero predictions. Scoping keeps 100% of prediction reviews so `dueClaims` (`verdicts`) never stalls. |
| `verdict` | Hourly, `maxToolTurns: 8` | Removed from `start.ts` | **Hourly (`verdicts` task), `maxToolTurns: 4`** | Predictions continue resolving (no `overdue` regression); tool-loop cap prevents runaway token calls. |
| `story-brief` | Rewrite at +3 claims, serial | Rewrite at +6 claims, parallel | **Rewrite at +6 claims, parallel** | First brief still appears at 3 claims; cuts rewrite churn without dropping coverage. |
| `noise`, `events`, `story`, `story-merge` | Haiku, thinking on | Haiku, `thinking: false` | **Haiku, `thinking: false`** | Cuts unnecessary thinking tokens on structured classification/matching steps. |

## Cost comparison (24h prod baseline)

Baseline numbers are measured from prod `llm_calls` over the 24h window in `docs/reviews/2026-12-15-parallel-loops-vs-prod-grade.md`. Projected "After" numbers apply the measured prod replay ratios for `resolve` (49.7% kept) and `review` (30.7% prediction-bearing).

| Step | Before 24h (measured) | After 24h (inferred) | Delta / day | Notes |
|---|---:|---:|---:|---|
| `resolve` | $28.48 | ~$14.15 | **-$14.33** | 50.3% calls eliminated in SQL before Sonnet; 0 real merges lost (measured) |
| `arguments` | $24.15 | $24.15 | $0.00 | Unchanged; core extraction |
| `review` | $12.27 | ~$3.77 | **-$8.50** | `--predictions-only` skips 69.3% non-prediction spend (measured) |
| `verdict` | $2.18 | <=$2.18 | $0.00 | Kept hourly; `maxToolTurns` capped at 4 |
| `avatar` | $1.49 | $1.49 | $0.00 | Unchanged |
| `clean` | $0.78 | $0.78 | $0.00 | Kept on Sonnet, hourly |
| `story` + `events` + `gate` + `story-merge` + `story-brief` + `activities` | $1.39 | <=$1.39 | $0.00 | `thinking: false` + `REWRITE_CLAIMS = 6` lower token usage further (unmeasured) |
| **Total** | **$70.70** | **~$47.90** | **-$22.80 (-32%)** | **~$685/month saved with 0 disabled features and 0 lost merges** |

## Why the grade report's Finding #1 was refuted

The grade report tested our SQL pre-filter against `l.output->>'verdict'` (what Sonnet proposed) without checking `l.dropped` (what `checkPair` actually merged). Re-running the same 24h prod query with `was_dropped = (coalesce(array_length(l.dropped, 1), 0) > 0)`:

| Kept by pre-filter | Verdict | Dropped by `checkPair` | Calls (24h prod) |
|---|---|---|---:|
| `false` | `different` | `false` | 2,139 |
| `false` | `re_report` | `true` | 412 |
| `false` | `same` | `true` | 31 |
| `false` | `re_report` or `same` | `false` | **0** |
| `true` | `different` | `false` | 1,882 |
| `true` | `re_report` | `false` | 587 |
| `true` | `re_report` | `true` | 34 |
| `true` | `same` | `false` | 27 |
| `true` | `same` | `true` | 17 |

All 443 `re_report` and `same` proposals filtered out were already rejected by `checkPair` after paying Sonnet. Actual merge recall loss is 0 of 614 (0.0%).

## Files changed in this review-fix pass

- `src/pipeline/resolve.ts`: reverted `resolveAgent` to `sonnet`, kept SQL pre-filter.
- `src/pipeline/clean.ts`: reverted `cleanAgent` to `sonnet`.
- `src/pipeline/review.ts`: added `predictionsOnly` option to `reviewOnce`.
- `src/cli.ts`: restored `holdForArguments` on `fiber stories`, added `--predictions-only` to `fiber review` and `fiber videos sync`.
- `scripts/start.ts`: lowered loop concurrency to ~10 peak (`gate: 3`, `articles: 2`, `videos: 2`, `resolve: 2`, `stories: 1`), restored hourly `verdicts`, `review --predictions-only`, and `clean`.
