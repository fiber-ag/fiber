# Phase 3: Resolution across sources Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claims about the same thing from different sources and speakers resolve into one live claim with all its evidence and voices, and claims that name an event get a `refers_to` edge to one shared event row.

**Architecture:** Stage 6 lives in `src/pipeline/resolve.ts`. Code finds candidate claim pairs (shared entity, within 7 days, `pg_trgm` similarity). The `resolve` agent (Sonnet, subject kind `pair`) returns a verdict, and code checks the verdict against the same-claim rule before it merges. A merge sets the later claim to `merged`, writes `same_as`, and copies the loser's active edges onto the survivor under the resolve call's id. A wrong merge is undone by retracting every edge that call wrote. A second agent, `events` (Haiku, subject kind `claim`), links each live claim to the events it names. `/api/claims` and `/feed` read the survivor's edges, so they show one claim with all its voices.

**Tech Stack:** Node 26 native TypeScript, `node:test`, Postgres 16 with `pg_trgm`, Next.js (`web/`), models through `src/llm.ts`.

**Spec:** `docs/superpowers/specs/2026-12-05-agent-pipeline-design.md` (stage 6, "The knowledge graph", the same-claim rule). Builds on `docs/superpowers/plans/2026-12-05-pipeline-foundation-articles.md`.

## Global Constraints

- Postgres 16 with `pg_trgm` only. No new npm dependencies. Models only through `src/llm.ts`.
- An edge is never deleted; a wrong one gets `retracted_at`. A merged claim keeps its id and its `same_as` edge points to the survivor.
- A draft or verdict that fails a check is dropped with a reason in `llm_calls.dropped`, never repaired.
- A prompt file is frozen once calls exist for its version.
- Migration number is `020` (`db/migrations/020_resolution.sql`). Streams owns 019, Review owns 021.
- Never read or print `.env`. Real runs use `node src/cli.ts …` without `--env-file`.
- Don't edit `web/` files outside `web/lib/claims.ts`, `web/lib/claims.test.ts`, `web/app/feed/page.tsx`, `web/lib/monitor.ts`, and the `resolve` node and its edges in `web/components/PipelineFlow.tsx`.
- Tests run per-schema like `test/pipeline.test.ts` (`create schema …_test_<pid>`, `search_path`, drop in `finally`).
- Branch `feat/phase-3-resolution`. Commit, don't push or merge.

## Decisions (please confirm)

1. **Survivor.** The claim with the earlier `first_said_at` survives (lower id on a tie). The other becomes `merged`.
2. **Merge copies edges.** The survivor gets copies of the loser's active `about`, `evidenced_by`, `refers_to`, `supports` and `attacks` edges (both directions, self-links skipped), and also `voices` when the verdict is `same`. Each copy has `call_id` = the resolve call and `meta.merged_from` = the loser's id. The read side stays as it is, and moves stay on the survivor.
3. **`re_report` versus `same`.** For a re-report, each loser evidence span gets a `re_report_of` edge to the survivor's earliest evidence span, and no `voices` edges are copied. For `same` (an independent speaker), the loser's `voices` edges are copied.
4. **Undo.** `undoMerge(db, callId)` retracts every active edge with that `call_id` and sets the loser back to `live`. The successful call stays, so the pair is not re-merged. `fiber unmerge CALL_ID` exposes it.
5. **Events need a second agent.** The spec's stage 6 names only `resolve`, but a pair verdict cannot place a lone claim on an event. The `events` agent (Haiku, subject `claim`) runs once per live claim. It sees up to 10 existing events whose name has `word_similarity` ≥ 0.4 with the statement. It returns at most 3 references, each either an existing event id or a new `{name, occurs_on, kind}`. Events are unique on `(lower(name), occurs_on)`.
6. **Thresholds** (from the dev data on 2026-12-05: the two true duplicates score 0.30 and 0.60 and the highest unrelated pair scores 0.25): statement `similarity` ≥ **0.28**, or an evidence span pair with `similarity` ≥ **0.6** (a replayed or syndicated passage).
7. **Wiring.** `resolveOnce` runs after `pipelineOnce` in the `fiber pipeline` loop. `pipelineOnce` itself is unchanged, which keeps conflicts with the Streams branch small.

## Review Focus

1. **A chain inside one pass.** A merges into B, and a later pair in the same pass still names A. The pair is skipped with no model call. Test in Task 2.
2. **The model says `same` but the rule says otherwise.** Stance, target, prediction direction, threshold or target time differ, or only one claim has a condition. The pair is not merged, and the reason is in `dropped`. Test in Task 2.
3. **Premise and claim from one article.** Claims from the same `arguments` call, or claims linked by `supports` or `attacks`, are never candidates. Test in Task 1.
4. **Undo, then run the pass again.** The pair is not merged a second time, and the loser shows in the feed again. Test in Task 2.
5. **Two claims name the same event in different words on the same day.** The second claim matches the existing event, or it is folded into it by the unique key. The result is one event row. Test in Task 3.

---

## File structure

| File | Responsibility |
|---|---|
| `db/migrations/020_resolution.sql` | `events` table, trigram indexes on `claims.statement` and `spans.text` |
| `src/agent.ts` | `Subject.kind` gains `'claim'` (one-word change) |
| `src/pipeline/resolve.ts` | Candidates, `checkPair`, `mergePair`, `undoMerge`, the `resolve` and `events` agents, `resolveOnce` |
| `prompts/resolve/v1.md`, `prompts/events/v1.md` | Agent instructions |
| `src/cli.ts` | `pipeline` loop calls `resolveOnce`; new `unmerge CALL_ID` |
| `test/resolve.test.ts` | Pure checks and per-schema integration |
| `web/lib/claims.ts`, `web/lib/claims.test.ts` | `merged_from`, `events`, `evidence[].re_report_of` |
| `web/app/feed/page.tsx` | Every source's quote, a re-report tag, event chips |
| `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx` | Resolve counts; the `resolve` node goes live |

---

### Task 1: Schema and candidate pairs

**Files:**
- Create: `db/migrations/020_resolution.sql`, `src/pipeline/resolve.ts`, `test/resolve.test.ts`
- Modify: `src/agent.ts` (Subject kind union)

**Interfaces:**
- Produces: `RESOLVE_PROMPT = 'v1'`, `MIN_STATEMENT_SIM = 0.28`, `MIN_SPAN_SIM = 0.6`, `WINDOW_DAYS = 7`, `pendingPairs(db: Db, version: string, limit: number | null): Promise<[string, string][]>`. Each pair is `[lo, hi]` claim ids as strings in numeric order. The subject id is `` `${lo}:${hi}` ``.

Migration: `events (id bigserial pk, name text not null, occurs_on date not null, kind text not null check (kind in ('scheduled','happened')), call_id bigint references llm_calls, created_at timestamptz default now())`, `unique index events_key on events (lower(name), occurs_on)`, `gin (statement gin_trgm_ops)` on claims, `gin (text gin_trgm_ops)` on spans, `gin (name gin_trgm_ops)` on events.

- [ ] **Step 1: Write the failing test** `pendingPairs finds same-entity pairs within 7 days and skips same-call, linked and far-apart claims`. Seed `llm_calls` and six groups of two claims. Each group's statements differ from every other group's (similarity < 0.28 across groups), and each claim has an `about` edge to `cg:bitcoin` unless noted:
  - 1 and 2: from different calls, one day apart, statements "Elon Musk says Bitcoin remains safe for now amid quantum concerns" and "Elon Musk says bitcoin holders' coins are safe for now amid the quantum concerns". Paired.
  - 3 and 4: identical statements from the same call. Not paired.
  - 5 and 6: identical statements, 10 days apart. Not paired.
  - 7 and 8: identical statements, but 8 is `about` `cg:solana` only. Not paired.
  - 9 and 10: identical statements, with a `supports` edge 10 → 9. Not paired.
  - 11 and 12: unrelated statements, each with an evidence span whose text is the same 200-character passage. Paired.

  Assert `deepEqual(await pendingPairs(db, 'v1', null), [['1','2'], ['11','12']])`. Then insert a successful `resolve` call for subject `pair` `1:2` and assert that `['1','2']` is gone. Insert three failed calls for `11:12` and assert that it is gone too.
- [ ] **Step 2:** Run `node --test test/resolve.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the migration, add `'claim'` to `Subject.kind`, and write `pendingPairs`. It is one query: a self-join of live claims on `b.id < a.id`, `a.call_id is distinct from b.call_id`, `abs(first_said_at diff) <= 7 days`, `exists` a shared active `about` dst, `(similarity(statements) >= 0.28 or exists evidence spans with similarity >= 0.6)`, no active `supports`/`attacks` edge either way, and the `MAX_ATTEMPTS = 3` pending pattern from `run.ts` keyed on `step = 'resolve'`, `subject_kind = 'pair'`. Order by `a.id, b.id`. Add a `ponytail:` comment: the self-join grows with claims per week; switch to the `%` operator on the gin index when it is slow.
- [ ] **Step 4:** Run `node --test test/resolve.test.ts`. Expected: PASS. Run `pnpm test`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(resolve): events table and candidate claim pairs`.

### Task 2: The `resolve` agent, merge and undo

**Files:**
- Create: `prompts/resolve/v1.md`
- Modify: `src/pipeline/resolve.ts`, `test/resolve.test.ts`

**Interfaces:**
- Consumes: `pendingPairs`, `runAgent`, `addEdge`.
- Produces:
  - `type ClaimCard = { id; statement; stance; certainty; condition; target; prediction; first_said_at: Date; entities: string[]; evidence: { span_id; source_id; title; said_at: Date; quote; speaker_name: string | null; attribution }[] }`
  - `type Verdict = { verdict: 'same' | 're_report' | 'different'; reason: string }`
  - `checkPair(v: Verdict, a: ClaimCard, b: ClaimCard): string[]` is pure. It returns no reasons for `different`.
  - `mergePair(tx, callId, survivor: ClaimCard, loser: ClaimCard, kind: 'same' | 're_report'): Promise<void>`
  - `undoMerge(db: Db, callId: string): Promise<boolean>`
  - `resolveAgent(version?, prompt?): Promise<Agent<[ClaimCard, ClaimCard], Verdict, { merged: boolean; verdict: string }>>`. Its id is `'resolve'` and its model is `'sonnet'`.
  - `resolveOnce(db, { limit?, run?, version?, prompt? }): Promise<ResolveSummary>`, where `type ResolveSummary = { pairs: number; merged: number; re_reports: number; events: number; refers: number; calls: number; errors: number; dropped: number; cost_usd: number }`. Task 3 fills `events` and `refers`.

`checkPair` reasons, each prefixed `pair <a>:<b>: ` (prefix omitted below):
- `stance differs`
- `target differs`: both are non-null and differ.
- `only one has a prediction`
- `prediction type differs`
- `direction differs`
- `threshold differs`: value or unit.
- `target_time differs`
- `only one has a condition`

Prompt v1 states the spec's same-claim rule. The verdict is `same` for an independent speaker asserting the same thing, `re_report` when the later evidence relays the earlier speaker's words, and `different` otherwise. Direction, threshold, target time or condition differing means `different`. The output schema is `{verdict: enum, reason: string maxLength 300}`.

- [ ] **Step 1: Write the failing tests:**
  - `checkPair drops merges that break the same-claim rule`. Pure. It covers each reason above, plus `different` → `[]` and a clean `same` → `[]`.
  - `resolveOnce merges re-reports and independent voices, skips chains, and undoes`. Seed claims 1 (Musk via outlet A, earliest), 2 (Musk via outlet B, later) and 3 (analyst X, same statement, later than 2). All three are about `cg:bitcoin` and come from different calls. Claim 2 has a `voices` edge from `p:musk`; claim 3 has one from `p:x`. The fake `run` returns `re_report` when the user message contains outlet B and `same` otherwise. After `resolveOnce`:
    - Claims 2 and 3 are `merged`, with `same_as` → 1.
    - Claim 1 has 3 active `evidenced_by` edges.
    - `voices` on 1 come from `p:musk` (its own) and `p:x`. There is no copy from claim 2.
    - One `re_report_of` edge runs from claim 2's span to claim 1's span.
    - The summary has `{pairs: 3, calls: 2, merged: 2, re_reports: 1}`: pair `2:3` is skipped because 2 is already merged.
  - Run it again: `calls: 0`.
  - `undoMerge(callFor('1:3'))` returns `true`. Claim 3 is `live`, its copied edges on claim 1 are retracted, and claim 1's own `about` edge stays active. Run `resolveOnce` again: `calls: 0`.
  - Rule drop: after the undo, insert claim 4 (the same statement as 1, stance `bearish`) and run again; the fake says `same`. Claim 4 stays `live`, and the call for subject `1:4` has `dropped` equal to `['pair 1:4: stance differs']`.
- [ ] **Step 2:** Run `node --test test/resolve.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `loadCard(db, id)` reads the claim with its active `about` and `evidenced_by` edges (span, episode, meta).
  - `store` locks both claims (`for update`). It drops `claim <id> no longer live` when either is not live, then runs `checkPair`, writes `dropped`, and merges only when no reason came back.
  - `mergePair` sets the loser to `merged`, adds `same_as` loser→survivor, and copies edges in one `insert … select` that swaps the loser's id for the survivor's on the matching side. It skips self-links. `on conflict do nothing` keeps the survivor's own edges. Copies carry `meta || {merged_from}` and the resolve `call_id`. For a re-report it adds the `re_report_of` edges.
  - In the loop, `resolveOnce` skips a pair without a call when either claim is no longer live.
- [ ] **Step 4:** Run `node --test test/resolve.test.ts`. Expected: PASS. Run `pnpm test`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(resolve): resolve agent merges same claims and re-reports, with undo`.

### Task 3: The `events` agent and CLI wiring

**Files:**
- Create: `prompts/events/v1.md`
- Modify: `src/pipeline/resolve.ts`, `test/resolve.test.ts`, `src/cli.ts`

**Interfaces:**
- Produces:
  - `EVENTS_PROMPT = 'v1'`
  - `type EventRef = { event_id: string | null; name: string; occurs_on: string | null; kind: 'scheduled' | 'happened' }`
  - `checkEvents(refs: EventRef[], candidates: string[]): { ok: EventRef[]; dropped: string[] }`, pure. Its reasons are:
    - `event <id> not a candidate`
    - `event <name>: no date`: a new event with no `occurs_on`.
    - `event <name>: bad date <x>`: the date fails a round-trip `YYYY-MM-DD` check.
  - `eventsAgent(…)`: id `'events'`, model `'haiku'`, subject `{kind: 'claim', id}`.
  - `resolveOnce` runs the events pass after the pairs pass, over live claims with no successful `events` call at the version and fewer than 3 attempts.

The output schema is `{events: [{event_id: string|null, name: string maxLength 80, occurs_on: date|null, kind: enum}] maxItems 3}`. Prompt v1: file only a dated, named occurrence the claim depends on or reports (a central bank meeting, an earnings date, an upgrade, a hack). Use a listed event id when it is the same occurrence. Otherwise return an empty list.

- [ ] **Step 1: Write the failing tests:**
  - `checkEvents drops unknown ids and bad dates`. Pure. It includes `2026-02-30`.
  - `the events pass links claims to one shared event`. Claim 1's fake returns a new event `{null, 'FOMC meeting', '2026-12-17', 'scheduled'}`. Claim 2's fake returns `{null, 'fomc meeting', '2026-12-17', …}`, which is folded by the unique key. Claim 3's fake returns `{event_id: '999'}`, which is dropped. Expect 1 `events` row, 2 `refers_to` edges, and `dropped` on claim 3's call equal to `['event 999 not a candidate']`. The summary has `refers: 2, events: 1`.
- [ ] **Step 2:** Run `node --test test/resolve.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The events pass. Insert a new event with `on conflict ((lower(name)), occurs_on) do update set name = events.name returning id`, then add `refers_to` claim→event with the call id.
  - `cli.ts` `pipeline`: after `pipelineOnce`, call `resolveOnce(db, { limit })` and print `resolve: N pairs, N merged, N re-reports, N refers, N errors, cost_usd X`.
  - New `unmerge CALL_ID` command: print `unmerged` or `nothing to undo`, and add it to the usage line.
- [ ] **Step 4:** Run `node --test test/resolve.test.ts`. Expected: PASS. Run `pnpm test`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(resolve): events agent links claims to events; pipeline runs resolution`.

### Task 4: API and feed show one claim with all its voices

**Files:**
- Modify: `web/lib/claims.ts`, `web/lib/claims.test.ts`, `web/app/feed/page.tsx`

**Interfaces:**
- Produces: `ClaimView` gains:
  - `merged_from: string[]`: the sources of active `same_as` edges into this claim.
  - `events: { id: string; name: string; occurs_on: string; kind: string }[]`: from active `refers_to` edges, ordered by `occurs_on`.
  - `evidence[i].re_report_of: string | null`: the `dst` span of an active `re_report_of` edge from this span.

- [ ] **Step 1: Extend the test.** Building on the existing fixture:
  - Claim 1 has `merged_from` `['2']`.
  - Add an event plus a `refers_to` edge, and assert `events` equals `[{id:'1', name:'FOMC meeting', occurs_on:'2026-12-17', kind:'scheduled'}]`.
  - Add a second span with a `re_report_of` edge to span 1 and an `evidenced_by` edge on claim 1. Its evidence has `re_report_of: '1'`, and the first span's evidence has `null`.
- [ ] **Step 2:** Run `cd web && node --test lib/claims.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add two queries to `shape()`'s `Promise.all` (`same_as` incoming, and `refers_to` joined to `events`) and a scalar subquery for `re_report_of` in the evidence query. In the feed:
  - List every evidence quote with its source title and tag a re-report "re-report".
  - Show "in N sources" when the evidence spans more than one episode.
  - Show event chips `name · occurs_on`.
  - Keep the existing "said by N people".
- [ ] **Step 4:** Run `cd web && node --test lib/claims.test.ts && pnpm exec tsc --noEmit`. Expected: PASS, no type errors.
- [ ] **Step 5:** Commit `feat(web): feed and API show merged claims with every source, voice and event`.

### Task 5: Monitor

**Files:**
- Modify: `web/lib/monitor.ts` (COUNTS only), `web/components/PipelineFlow.tsx` (the `resolve` spec and its two links only)

- [ ] **Step 1: Implement.** Add to COUNTS:
  - `pairs`: successful `resolve` calls.
  - `merged`: claims with status `merged`.
  - `re_reports`: active `re_report_of` edges.
  - `refers`: active `refers_to` edges.
  - `events`: rows in `events`.
  - `last_resolve_at`: max `created_at` of `resolve` and `events` calls.

  Set the `resolve` node to `tone: "live"`, `status: "live"`, detail `` `${pairs} pairs · ${merged} merged · ${re_reports} re-reports` ``, and `lastAt: t.last_resolve_at`. Make `merge→resolve` live, labelled `` `${pairs} pairs checked` ``, and `resolve→publish` live, labelled `` `${merged} merged` ``. No other node or link changes.
- [ ] **Step 2: Verify.** Run `cd web && pnpm exec tsc --noEmit`. Start the dev server and open `/monitor`. The resolve node is solid and shows real counts.
- [ ] **Step 3:** Commit `feat(monitor): resolve stage goes live with pair, merge and re-report counts`.

### Task 6: A real run

- [ ] Run `node src/cli.ts migrate`, then `node src/cli.ts pipeline --once --limit 20`, without `--env-file`. This adds article episodes, then resolves.
- [ ] Record the following for the report, and check `/feed` for the Musk "safe for now" claim showing two sources:
  - The pairs checked, merges and re-reports, with each verdict's reason.
  - Event refers and drop reasons.
  - Cost.
