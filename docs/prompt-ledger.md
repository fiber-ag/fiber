# Prompt Cutover Ledger

Tracks prompt version bumps and deliberate in-place prompt cutovers so `llm_calls`, `eval_runs`, and `/agents/[id]` metrics remain interpretable over time.

| Date (UTC) | Commit | Prompts | Change Type | Summary & Rationale |
|---|---|---|---|---|
| 2026-12-15 11:26Z | `eb5dda5` | `arguments/v6`, `arguments/x-v1`, `arguments/stream-v4`, `arguments/video-v3`, `clean/v1`, `verdict/v1` | **In-place cutover** (deliberately skipped re-argue cost) | Aligned `certainty` with `review` (forecasts/plans are never `certain`), standardized `about` to exclude speakers unless the claim is about them, extracted shared partials into `prompts/_shared/`, updated `clean/v1` for `speaker`/`kind`/`certainty`/`stance` failures, and generalized `verdict/v1` across all sources/tools with untrusted-page framing. Episodes argued before `2026-12-15T11:26:00Z` retain pre-cutover behavior; newer episodes get the updated rules without triggering a bulk re-argue pass. |
| 2026-12-15 | *(follow-up to `eb5dda5`)* | `review/v6` (articles/X), `review/v7` (videos) | **Version bump** (`v4` -> `v6`, `v5` -> `v7`) | Restored `review/v4.md` and `review/v5.md` to their original 9-criterion definitions so historical `llm_calls` stay faithful. Introduced `v6` and `v7` to add the 10th criterion (`stance`), include `\| tradable` in `reviewMessage`, and use a cache-invariant `key` pattern (`^c\d+$`) in `reviewSchema`. Post-deploy watch item: monitor `reviews do not match claims` errors against the ~6/day pre-change baseline. |
