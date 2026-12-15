# In-place prompt cutovers

Prompt files are normally versioned on rule changes. When a rule fix is applied in place to avoid a backfill wave, record its commit and UTC timestamp here so evals and reports can split `llm_calls` by `created_at`.

## `eb5dda5` (2026-12-15T11:26:15Z)

- **Scope.** `arguments/v6`, `arguments/x-v1`, `arguments/stream-v4`, `arguments/video-v3`, `review/v4`, `review/v5`, `clean/v1`, `verdict/v1`.
- **Changes.** Unified shared `certainty`, `prediction`, `stance`, and `targets` rules via `prompts/_shared/` partials; aligned `about` speaker exclusion between arguments and review; added `stance` auditing to review `v4` and `v5`; updated `clean/v1` and `verdict/v1` for current criteria, tools, and untrusted-source framing.
- **Reason kept in place.** Avoided triggering a 7-day article and 14-day X re-argue and re-review backfill during the parallel-loop rollout and 24-hour cost measurement window.
- **Query split.** Filter `llm_calls.created_at >= '2026-12-15T11:26:15Z'` for post-cutover rows.

## `c6c1768` (2026-12-15T13:45:42Z)

- **Scope.** `arguments/video-v4`.
- **Changes.** Replaced inline `targets`, `stance` and `certainty` rules with the `prompts/_shared/` partials, and added the shared future-tense-opinion clause to its own `prediction` block. Updated the candidate-entities line to name the `| tradable` marker.
- **Reason kept in place.** `video-v4` shipped from `origin/main` hours earlier and missed the `eb5dda5` cutover. A new version would trigger another video re-argue backfill.
- **Query split.** Filter `llm_calls.created_at >= '2026-12-15T13:45:42Z'` for post-cutover `video-v4` rows.
