# Phase 6: Cleaning Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every correction to the graph, from a person or from the `clean` agent, is one typed edit that writes a `revisions` row in the same transaction, and any revision can be undone from the CLI. The `clean` agent reads review findings and near-duplicate entities, proposes edits, and code checks each one. Reversible content edits are applied on their own. Identity edits wait for a person. Claims marked `reextract` are re-read by the arguments agent.

**Architecture:** `src/identity.ts` keeps the phase 4 edits (alias, voice retraction) and gains a shared helper that moves `voices` edges when spans change speaker. A new `src/edits.ts` holds the other typed edits (merge claims, retract edge, rename entity, reassign one span's speaker, mark span noise, mark claim for re-extraction) and `undoRevision`, which dispatches on a new `revisions.edit` column. Merges reuse `mergePair`, and undo reuses a per-loser `unmerge` extracted from `undoMerge`. `src/pipeline/clean.ts` builds cases (claims whose review failed, and near-duplicate entity pairs), runs the `clean` agent through `runAgent`, stores each proposed edit in a new `proposals` table with its status and drop reasons, then applies the auto ones, each in its own transaction. `reextractOnce` in `src/pipeline/run.ts` re-runs the arguments agent on the subject (article episode or stream window) of each live claim marked `reextract`. The existing `store` retracts the old claims.

**Tech Stack:** Node 26 native TypeScript, `node:test`, Postgres 16 via `pg` (with `pg_trgm`), Next.js 16 (`web/`, monitor only), models through `src/llm.ts`.

**Spec:** `docs/superpowers/specs/2026-12-05-agent-pipeline-design.md`: "Revisions and the cleaning agent", the `clean` row of the pipeline table, "Memory → Identity memory", and "Quality and evaluation". It also takes the follow-ups from `docs/superpowers/plans/2026-12-06-phase-4-identity.md`.

## Global Constraints

- Postgres 16 with `pg_trgm` only. No new npm dependencies. Models only through `src/llm.ts`.
- The agent never writes SQL. It names an edit and its arguments, and code runs the edit.
- Every edit writes one `revisions` row (`target_table`, `target_id`, `before`, `after`, `actor`, `call_id`, `reason`, and the new `edit`) in the same transaction as the change. Human edits use the same functions with `actor = 'human:<git user.name>'`.
- Drop, never repair. A proposed edit that fails a check is stored with status `dropped` and its reasons. It is never adjusted.
- Prompts are frozen once calls exist. This plan adds `prompts/clean/v1.md`. The defaults stay arguments `v4`, `stream-v3` and review `v2`, and working-memory context stays on.
- Migration `db/migrations/024_cleaning.sql`.
- Never read or print `.env`. Real runs use `node src/cli.ts …`.
- Tests: `node --test test/<file>.test.ts`, one file at a time, each in its own schema through `test/schema.ts` `withSchema`.
- Shared dev database `fiber`: check `pg_stat_activity` before a real run, and never start a `fiber pipeline` loop. Undo is shown to work on the dev graph (Task 7, Step 2) before the agent touches it.
- `web/`: edit only `web/lib/monitor.ts` (`COUNTS`) and, in `web/components/PipelineFlow.tsx`, the `clean` node and its `clean→publish` link.
- Branch `feat/phase-6-cleaning`. Commit. Do not push. Merge to local `main` only after the user approves.

## Decisions (builder's calls, for your approval)

1. **What applies on its own, and what waits.** Precision over volume. An edit is applied automatically only if a later undo puts back exactly what it changed, and if it touches one claim's record:
   - **Auto:** `retract_edge`, `mark_span_noise`, `reextract_claim` and `merge_claims`. A merge must also pass `checkPair`, the same rule that resolution uses.
   - **Waits for a person (status `pending`):** `add_alias`, `rename_entity` and `reassign_span_speaker`. Identity edits spread to every claim that the person voices. Phase 4 showed that a model's guess at a spelling needs a person to confirm it. A person runs `fiber clean approve ID --reason …` or `fiber clean reject ID --reason …`. Approval runs the same checks again, then the edit.
2. **Cases the agent works on.** It works on two kinds of case, at most `--limit` (default 10) per run, newest first:
   - **`claim` case.** A live claim with a failing review verdict. It is found through the mined lessons: `memories.origin = 'review'` and `example.call_id`/`example.statement` point to `claims.call_id`/`statement`. The dev database has 29 such claims. The agent sees:
     - the claim card;
     - the failed criteria and the review note;
     - each active edge of the claim, with its id;
     - its evidence spans, with id, text, voice and noise label;
     - up to 3 similar live claims (shared entity, within 7 days, `similarity ≥ MIN_STATEMENT_SIM`, not linked);
     - for stream spans, the linked speakers of that session.
   - **`entities` case.** Two entities of the same type that are both canonical, where at least one was made by an agent or a person (`meta.origin` is set), and with `similarity(name) ≥ 0.45` or `word_similarity ≥ 0.6`. The registry's own look-alikes (tokenized SpaceX variants, for example) are separate coins on purpose, so a pair of two registry entities is never a case. The dev database has 0 of these today, because the 5 misspellings were aliased in phase 4.
   - **Not a case:** claims marked `reextract`. Code re-extracts them (Decision 4), and the agent is not asked.
3. **The edits an agent may propose, per case.** Code drops anything else:

   | Case | Edit | Code checks (drop reason when one fails) |
   |---|---|---|
   | claim | `retract_edge(edge_id)` | The edge is active and belongs to this claim. `rel` is one of `about`, `supports`, `attacks` or `refers_to`. An `about` edge needs a failed `entities` criterion, and it can't be the claim's last `about`. |
   | claim | `merge_claims(claim_id)` | `claim_id` is one of the offered similar claims. Both claims are live. `checkPair` with verdict `same` returns nothing. The earlier claim survives. |
   | claim | `mark_span_noise(span_id, label)` | The span is evidence of this claim. `label` is in the noise enum, is not `conversation`, and differs from the current label. |
   | claim | `reextract_claim()` | The claim is live and not already marked. |
   | claim | `reassign_span_speaker(span_id, to)` | The span is a stream span that is evidence of this claim. `to` is null or a linked speaker of that session. `to` differs from the current person. |
   | entities | `add_alias(from, to)` | `{from, to}` is the case's pair. `addAlias`'s own checks are run in a transaction that is rolled back. |
   | entities | `rename_entity(entity_id, name)` | The entity is in the pair. The name is 2–80 characters and differs from the current name. |

   The agent proposes at most 3 edits per case, each with a reason. Its answer `{"edits": []}` is valid and means "no change".
4. **Re-extraction re-runs the whole subject.** A live claim with `reextract` set names its call's subject, either `episode:<id>` or a `window` id. `reextractOnce` re-runs the arguments agent on that subject, at today's default version (`v4` for episodes, `stream-v3` for windows) and with context on. The agent's existing `store` retracts every live claim from earlier calls on that subject, and files the new ones without `reextract`. Context now carries the mined lesson for that claim; phase 7's eval measured context lifting pass from 0.647 to 0.706. Resolution already undoes merges whose survivor was retracted. Each subject gets at most 3 errored attempts after the newest flagged claim's call. The pass runs at the end of `pipelineOnce` and at the end of `fiber clean`. When the new call files nothing, the old claims stay retracted. That is the point.
5. **Undo is one function, `undoRevision(db, id, actor)`.** It dispatches on `revisions.edit`, marks the row `undone_at`, and writes its own `undo` revision. It undoes only what is still as the edit left it. It refuses in these cases:
   - the revision is already undone;
   - the revision is itself an `undo` or `retract_alias`;
   - a later revision on the same `(target_table, target_id)` has not been undone;
   - for `reextract_claim`, the claim has already been re-extracted (it is retracted).

   `fiber unmerge CALL_ID` keeps working for resolve calls.
6. **The phase 4 follow-ups:**
   - **`claims.reextract` is now read** by `reextractOnce`.
   - **A merged claim's voice.** The shared helper `moveSpanVoices` moves `voices` edges on every claim, live or merged, that cites the moved spans as primary evidence. It sets `reextract` only on live ones. So after `undoMerge` the loser comes back with the right speaker. The helper also stops over-retraction: it keeps the old person's `voices` edge when that person still has another primary span on the claim.
   - **`addAlias` and `span_mentions`/`voiceprints`: left as they are.** Every reader (`loadAliases`, `matchVoices`, the speaker candidates) goes through `entity_canonical`. A mention row matters only before its window is argued. Moving those rows would add undo state for no change anyone can see.
7. **`resolveOnce`'s stranded-merge loop undoes per loser, not per call.** A `clean` call can make more than one merge. `undoMerge(callId)` retracts every edge that carries the call id, so in that loop it would undo sibling merges. Both paths now use `unmerge(tx, sameAsEdgeId)`.

## Review Focus

1. **Two edits from one call touch the same claim** (for example, a merge, then a retract of an edge the merge copied). Expected: each is applied in its own transaction against fresh state. The second is dropped with a reason if its target is gone. Test in Task 4.
2. **Undo after a later edit on the same target.** Expected: refused with `later revision N`. Undo the later one first. Test in Task 2.
3. **A re-extracted claim was a merge survivor.** Expected: after `reextractOnce` and then `resolveOnce`, the loser is live again and its edges are back. Test in Task 3.
4. **An approved pending alias fails at approval time** (another alias landed in between). Expected: the proposal goes to `dropped` with `addAlias`'s error, and nothing changes. Test in Task 4.
5. **The model answers with a claim or edge id from outside its case.** Expected: the edit is dropped with `not in case`, and the other edits still apply. Test in Task 4.

## File structure

| File | Change |
|---|---|
| `db/migrations/024_cleaning.sql` | Adds `revisions.edit` (backfilled, not null) and the `proposals` table |
| `src/graph.ts` | `addEdge` returns the new edge's id, or null |
| `src/pipeline/resolve.ts` | `mergePair` returns the ids of the edges it added. Adds `unmerge(tx, sameAsEdgeId)`. `undoMerge` and the stranded loop use it |
| `src/identity.ts` | Exports `revise` and `Actor`. Adds `moveSpanVoices`. `retractSpeaker` uses it. Each phase 4 edit writes `edit` |
| `src/edits.ts` (new) | `mergeClaims`, `retractEdge`, `renameEntity`, `reassignSpan`, `markNoise`, `markReextract`, `undoRevision` |
| `src/pipeline/clean.ts` (new) | Cases, the `clean` agent, `checkEdit`, `applyProposal`, `cleanOnce`, `decideProposal` |
| `prompts/clean/v1.md` (new) | The `clean` agent's prompt |
| `src/pipeline/run.ts` | `loadWindowInput` taken out of `pendingWindows`. Adds `reextractOnce`, called at the end of `pipelineOnce`. `loadEpisodeInput` skips spans whose `noise` is set and is not `conversation` |
| `src/cli.ts` | `clean`, `clean pending\|approve\|reject`, `revisions`, `undo` and `edit …` |
| `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx` | `clean` counts. The node and its link go live |
| Tests | `test/edits.test.ts` and `test/clean.test.ts` (new). Additions to `test/identity.test.ts`, `test/resolve.test.ts` and `test/pipeline.test.ts` |

---

### Task 1: Migration 024, edge ids, and per-loser unmerge

**Files:**
- Create: `db/migrations/024_cleaning.sql`
- Modify: `src/graph.ts`, `src/pipeline/resolve.ts`, `src/identity.ts`
- Test: `test/resolve.test.ts`, `test/identity.test.ts`

**Interfaces:**
- Produces:
  - `addEdge(tx, e): Promise<string | null>`. It returns the id of the inserted edge, or null when the edge already exists.
  - `mergePair(tx, callId: string | null, survivor, loser, kind): Promise<string[]>`. It returns every edge id it added, including the `same_as` and `re_report_of` edges.
  - `unmerge(tx: pg.PoolClient, sameAsEdgeId: string): Promise<string | null>`. It returns the loser's id, or null when the edge isn't an active `same_as`. It retracts:
    - that edge;
    - the active edges with `meta->>'merged_from' = loser`;
    - when the edge has a `call_id`, the `re_report_of` edges with that `call_id` whose `src_id` is one of the loser's evidence spans.

    It then restores the loser's status by the existing "newer call" rule.
  - `undoMerge(db, callId)` is now `unmerge` on that call's active `same_as` edge. The stranded loop in `resolveOnce` calls `unmerge` on each stranded `same_as` edge id.
  - Migration:

    ```sql
    alter table revisions add column edit text;
    update revisions set edit = case when target_table = 'stream_speakers' then 'retract_speaker' when after is null then 'retract_alias' else 'add_alias' end;
    alter table revisions alter column edit set not null;
    create table proposals (
      id          bigserial primary key,
      call_id     bigint not null references llm_calls,
      edit        text not null,
      args        jsonb not null,
      reason      text not null,
      status      text not null check (status in ('applied', 'dropped', 'pending', 'rejected')),
      dropped     text[] not null default '{}',
      revision_id bigint references revisions,
      decided_by  text,
      created_at  timestamptz not null default now(),
      decided_at  timestamptz
    );
    create index proposals_status on proposals (status);
    ```
  - `addAlias`, `retractAlias` and `retractSpeaker` pass `edit` (`add_alias`, `retract_alias`, `retract_speaker`) through `revise(tx, a, edit, table, id, before, after)`, which is now exported.

- [ ] **Step 1: Write the failing tests.**
  - `test/resolve.test.ts` `unmerge undoes one merge of a call that made two`. Seed claims A, B, C and D. Run `mergePair(tx, X, A, B, 'same')` and `mergePair(tx, X, C, D, 'same')` with the same call id `X`. Then call `unmerge` on B's `same_as` edge. Expected:
    - B is `live`, and B's copies on A are retracted;
    - D is still `merged`, and D's copies on C are active.
  - `test/resolve.test.ts` `mergePair returns the edges it added`. Expected: the returned ids equal the ids of the active edges that have `call_id = X` after the merge.
  - `test/identity.test.ts` `revisions carry their edit`. After `addAlias` and then `retractAlias`, the revisions' `edit` column is `['add_alias', 'retract_alias']`.
- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test test/resolve.test.ts` and `node --test test/identity.test.ts`. Expected: FAIL (`unmerge` is not exported, and the `edit` column does not exist).
- [ ] **Step 3: Implement the migration, `addEdge`, `mergePair`, `unmerge` and `revise`.**
- [ ] **Step 4: Run the tests and confirm they pass.** Run both files, then `node --test test/pipeline.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(revisions): edit kind, proposals table, per-loser unmerge`.

### Task 2: Typed edits and undo

**Files:**
- Create: `src/edits.ts`, `test/edits.test.ts`
- Modify: `src/identity.ts`

**Interfaces:**
- Consumes: `revise` and `Actor` (`src/identity.ts`), plus `mergePair`, `unmerge`, `loadCard` and `checkPair` (`src/pipeline/resolve.ts`).
- Produces. Each function runs in its own `transaction`, throws an `Error` with a short reason when its preconditions fail, and returns `{ revisionId: string }`, plus the fields listed:
  - `moveSpanVoices(tx, spans: string[], old: string, to: string | null, a: Actor): Promise<{ claims: string[]; retracted: string[]; added: string[] }>`. It lives in `src/identity.ts`. The spans already point to `to` when it is called. For each claim (any status) with an active `evidenced_by` edge to one of `spans` where `attribution` is `primary`:
    - it retracts `old`'s `voices` edge, unless `old` is still the person of another primary span on that claim;
    - when `to` is set, it adds `to`'s `voices` edge with `meta {reassigned_from}`;
    - it sets `reextract` to the reason on the live claims only.

    `claims` lists the live ones. `retractSpeaker` calls it.
  - `mergeClaims(db, survivor: string, loser: string, a: Actor)`. Both claims must be live and `checkPair({verdict:'same'}, …)` must be empty, or it throws `not live` or the `checkPair` reasons. It calls `mergePair(tx, a.call_id ?? null, S, L, 'same')`. Revision: `edit 'merge_claims'`, `target ('claims', loser)`, `before {status:'live'}`, `after {same_as: <id>, survivor, edges: [ids]}`.
  - `retractEdge(db, edgeId: string, a: Actor)`. The edge must be active, with `rel` in `about`, `supports`, `attacks` or `refers_to`. It can't be a claim's last `about`. Revision: `edit 'retract_edge'`, `target ('edges', id)`, `before` the edge row.
  - `renameEntity(db, id: string, name: string, a: Actor)`. Revision: `edit 'rename_entity'`, `before {name}`, `after {name}`.
  - `reassignSpan(db, spanId: string, to: string | null, a: Actor)`. The span's episode must be a stream. When `to` is set, it must resolve through `canonical` to a person. It updates the span's `person_id`, `person_confidence`, `person_evidence` and `person_call_id` the way `retractSpeaker` does, then calls `moveSpanVoices`. Revision: `edit 'reassign_span'`, `target ('spans', id)`, `before {person_id, person_confidence, person_evidence, person_call_id, edges: retracted}`, `after {person_id, edges: added, reextract: claims}`.
  - `markNoise(db, spanId: string, label: NoiseLabel, a: Actor)`. It sets `noise = label` and `noise_call_id = a.call_id ?? null`. When the old label was `conversation` and the new one is not, it sets `reextract` on the live claims that cite the span. Revision: `edit 'mark_noise'`, `before {noise, noise_call_id}`, `after {noise, reextract: [ids]}`.
  - `markReextract(db, claimId: string, a: Actor)`. The claim must be live and its `reextract` must be null. Revision: `edit 'reextract_claim'`, `before {reextract: null}`, `after {reextract: reason}`.
  - `undoRevision(db, id: string, a: Actor): Promise<{ revisionId: string }>`. It works as Decision 5 says. Per `edit`:

    | Edit | Undo |
    |---|---|
    | `merge_claims` | `unmerge(after.same_as)` |
    | `retract_edge` | Re-insert a copy of `before`, with `meta.restored_from` set, `on conflict do nothing` |
    | `rename_entity` | Set the name back where it still equals `after.name` |
    | `reassign_span` and `retract_speaker` | Point the span(s) back where they still have the new person, and restore the `stream_speakers` row for `retract_speaker`. Retract `after.edges`, re-insert copies of `before.edges`, re-insert `before.voiceprints`, and clear `reextract` on `after.reextract` claims where it is unchanged and the claim is live |
    | `mark_noise` | Restore `noise` and `noise_call_id` where `noise` still equals `after.noise`, and clear `reextract` as above |
    | `reextract_claim` | Clear `reextract` where it is unchanged. Refuse when the claim is retracted |
    | `add_alias` | `retractAlias(from)`, within the same transaction (move its body into a `tx` helper) |

- [ ] **Step 1: Write the failing tests** in `test/edits.test.ts`. Seed with `ARTICLE_SQL` and a `GOOD_DRAFT` filing, as `test/pipeline.test.ts` does, plus one stream episode with two voices for the speaker edits.
  - `each edit writes one revision and undo restores the graph`. Run it once per edit kind:
    1. Take `digest(db)`, a test helper that hashes the active edges `(src, rel, dst)`, claims `(id, status, reextract)`, spans `(id, person_id, noise)` and entities `(id, name)`.
    2. Apply the edit.
    3. Check that exactly one new revision exists, with the right `edit`.
    4. Run `undoRevision`.
    5. Expected: the digest equals the first one, the revision has `undone_at`, and an `undo` revision exists.
  - `mergeClaims refuses what checkPair refuses`. With different stances, expected throw `stance differs`, and no revision.
  - `retractEdge refuses the last about and a same_as`.
  - `undo refuses an undone revision, an undo, and one with a later edit on its target`. Rename E to "B", then rename it to "C". Undo of the first rename throws `later revision`. Undo the second, then undo the first. Expected: the name is back to the original.
  - `reassignSpan moves the voice on a merged claim too`. Seed claim L, voiced by `p:old` from span S, merged into claim K. Run `reassignSpan(S, 'p:new')`. Expected:
    - L and K both have an active `voices` edge from `p:new` and none from `p:old`;
    - `reextract` is set on K only.

    After `undoMerge`, L's speaker is `p:new`.
  - `moveSpanVoices keeps a voice the person still has on another span`. Claim C cites spans S1 and S2, both by `p:old`. Reassign S1. Expected: `p:old`'s `voices` edge on C is still active.
- [ ] **Step 2: Run them and confirm they fail.** Run `node --test test/edits.test.ts`.
- [ ] **Step 3: Implement `src/edits.ts` and `moveSpanVoices`.**
- [ ] **Step 4: Run the tests and confirm they pass.** Run `test/edits.test.ts`, then `test/identity.test.ts`, then `test/resolve.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(edits): typed edits with revisions, and undo`.

### Task 3: Re-extraction pass

**Files:**
- Modify: `src/pipeline/run.ts`
- Test: `test/pipeline.test.ts`

**Interfaces:**
- Consumes: `argumentsAgent`, `loadEpisodeInput`, `assembleContext`, and `unmerge` through `resolveOnce`.
- Produces:
  - `loadWindowInput(db, episodeId: string, bucket: number): Promise<EpisodeInput & { windowId: string }>`. Its body is the per-window part of `pendingWindows`, which now calls it.
  - `reextractOnce(db, { limit?, run?, context? }): Promise<{ subjects: number; calls: number; errors: number; retracted: number; filed: number; cost_usd: number }>`. It finds the distinct `(subject_kind, subject_id)` of the calls of live claims with `reextract` set, using the attempts rule from Decision 4. It runs the arguments agent (`ARGUMENTS_PROMPT` for an episode, `STREAM_PROMPT` for a window) through the same `argue` path that `pipelineOnce` uses. `retracted` counts the flagged claims that are no longer live afterwards.
  - `PipelineSummary.reextract?: Awaited<ReturnType<typeof reextractOnce>>`. `pipelineOnce` calls it last.
  - `loadEpisodeInput` keeps only spans where `noise is null or noise = 'conversation'`.

- [ ] **Step 1: Write the failing tests** in `test/pipeline.test.ts`:
  - `reextractOnce re-reads a flagged article and replaces its claims`. File `GOOD_DRAFT` (claims c1 and c2), then run `markReextract(c1)`. Run `reextractOnce` with a stub `run` that returns a draft with one claim. Expected:
    - one call has `subject_kind 'episode'`;
    - c1 and c2 are `retracted`;
    - one new live claim exists with `reextract` null.

    A second `reextractOnce` makes no call.
  - `reextractOnce re-reads a stream window without the noise span`. Mark a window's span as `promo` through `markNoise`. Expected: the re-run's `llm_calls.input` doesn't contain that span's text.
  - `a re-extracted survivor gives its loser back`. Merge L into K, mark K, run `reextractOnce`, then run `resolveOnce` with a stub that answers `different`. Expected: L is `live`.
  - `three failed re-reads stop`. With a stub that errors, run `reextractOnce` 4 times. Expected: 3 calls.
- [ ] **Step 2: Run them and confirm they fail.** Run `node --test test/pipeline.test.ts`.
- [ ] **Step 3: Implement `loadWindowInput`, `reextractOnce`, the noise filter and the wiring in `pipelineOnce`.**
- [ ] **Step 4: Run the tests and confirm they pass.** Run `test/pipeline.test.ts`, then `test/streams.test.ts`, then `test/review.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(pipeline): re-extract claims marked reextract`.

### Task 4: The `clean` agent

**Files:**
- Create: `src/pipeline/clean.ts`, `prompts/clean/v1.md`, `test/clean.test.ts`

**Interfaces:**
- Consumes: the edits from Task 2, `addAlias` and `loadCard`, `MIN_STATEMENT_SIM`, `WINDOW_DAYS` and `checkPair`.
- Produces:
  - `CLEAN_PROMPT = 'v1'`, `MIN_ENTITY_SIM = 0.45`, `MIN_ENTITY_WORD_SIM = 0.6` and `MAX_EDITS = 3`. Each threshold is a `ponytail:` knob.
  - `type EditName = 'retract_edge' | 'merge_claims' | 'mark_span_noise' | 'reextract_claim' | 'reassign_span_speaker' | 'add_alias' | 'rename_entity'`.
  - `AUTO: EditName[] = ['retract_edge', 'merge_claims', 'mark_span_noise', 'reextract_claim']`.
  - `type ProposedEdit = { edit: EditName; edge_id: string | null; claim_id: string | null; span_id: string | null; entity_id: string | null; to: string | null; label: string | null; name: string | null; reason: string }`. The model schema is flat: every key is required and may be null, and `edits` has at most `MAX_EDITS` items.
  - `type ClaimCase = { kind: 'claim'; card: ClaimCard; failed: string[]; note: string; edges: { id; rel; other: string; name: string | null }[]; spans: { id; text; stream: boolean; voice_label; person_id; noise }[]; similar: ClaimCard[]; speakers: { id; name }[] }`.
  - `type EntityCase = { kind: 'entities'; a: { id; name; type; origin; claims: number }; b: same }`.
  - `pendingCases(db, version, limit): Promise<(ClaimCase | EntityCase)[]>`. It works as Decision 2 says. The subjects are `{kind:'claim', id}` and `{kind:'pair', id:'<a>|<b>'}`. A case is pending when it has no successful `clean` call at this version, and fewer than 3 calls in all.
  - `checkEdit(c: ClaimCase | EntityCase, e: ProposedEdit): string[]`. This is the static part of Decision 3's table, run against the case snapshot. It returns drop reasons, each starting with the edit name. It is a pure function.
  - `cleanAgent(version?, prompt?): Promise<Agent<Case, ProposedEdit[], { proposals: string[] }>>`. `id 'clean'`, `model 'sonnet'`. `store` inserts one `proposals` row per edit:
    - `dropped`, with the reasons, when `checkEdit` fails;
    - otherwise `pending` for a non-AUTO edit;
    - otherwise `applied`, with a null revision, until `applyProposal` runs.
  - `applyProposal(db, id: string, actor: Actor): Promise<{ status: 'applied' | 'dropped'; reasons: string[] }>`. It calls the edit function with `{actor:'clean' or the person, reason: proposal.reason, call_id}`. On success it sets `revision_id` and `decided_at`. On a throw it sets `dropped` with the message. For `add_alias`, the arguments are `from = entity_id`, `to`.
  - `decideProposal(db, id: string, verdict: 'approve' | 'reject', a: Actor)`. Only a `pending` proposal can be decided, or it throws. Approve runs `applyProposal`. Reject sets `rejected`, `decided_by` and `decided_at`.
  - `cleanOnce(db, { limit = 10, run?, version?, prompt? }): Promise<CleanSummary>`, where `CleanSummary = { cases: number; calls: number; errors: number; proposed: number; applied: number; pending: number; dropped: number; cost_usd: number; reextract: ReextractSummary }`. For each case: `runAgent`, then `applyProposal` for each `applied` proposal from that call, in order. Then `reextractOnce`.
  - Prompt `prompts/clean/v1.md`. Its rules:
    - Propose an edit only when the evidence shown proves it. Otherwise answer no edits.
    - A failed `entities` criterion means a wrong `about`, so retract it. A failed `grounded`, `faithful`, `target`, `no_outlet` or `prediction` criterion means the claim's text is wrong. Use `reextract_claim`, which re-reads it with the review's lesson in context.
    - `merge_claims` only for a listed similar claim that asserts the same thing, with the same direction, threshold, time and condition.
    - Noise only for a promo, replay or prompt span.
    - For an entity pair, alias the misspelling to the correct spelling only when both names clearly mean the same real person or organisation. Otherwise propose nothing.
    - Never invent ids.

- [ ] **Step 1: Write the failing tests** in `test/clean.test.ts`, with seeded failing reviews (a review `llm_calls` row and `mineLessons`):
  - `pendingCases finds failing claims and agent-made look-alikes, not registry twins`. Seed:
    - a live claim with a failed `entities` verdict;
    - `p:parmi-olson` (origin speaker) and `p:parmy-olson`;
    - two registry assets both named "SpaceX".

    Expected: one claim case and one entities case. After an alias joins the two people, the entities case is gone.
  - `checkEdit` table tests:
    - an `edge_id` from another claim gives `retract_edge: not in case`;
    - the last `about` gives `retract_edge: last about`;
    - an `about` retract without an `entities` fail gives `retract_edge: entities did not fail`;
    - a `merge_claims` with a claim that isn't listed gives `not in case`;
    - `mark_span_noise` with `conversation` is dropped;
    - `add_alias` with an entity outside the pair is dropped.
  - `cleanOnce applies auto edits, holds identity edits, stores drops`. The stub `run` answers the claim case with `[retract_edge(good about), retract_edge(foreign edge), reextract_claim]`, and the entities case with `[add_alias(parmi→parmy)]`. Expected:
    - proposals have the statuses `applied, dropped, applied, pending`;
    - 2 revisions have `actor 'clean'` and `call_id` set;
    - the claim was re-extracted by the same `cleanOnce`, because the stub answers the arguments call too;
    - the alias doesn't exist yet.

    After `decideProposal(id, 'approve', human)`, the alias exists, the proposal is `applied` with a `revision_id`, and the revision's actor is the human.
  - `two edits on one claim: the second sees the first`. The stub answers `[merge_claims(similar), retract_edge(the claim's about)]`. Expected: the merge is applied. The retract targets the loser's own edge, which is still active, so it is applied too. The test asserts that every applied proposal has a revision. (This is Review Focus 1.)
  - `an approved alias that no longer fits is dropped`. Before approval, add the alias `parmi → x` by hand. Expected: approval leaves the proposal `dropped` with `already an alias`, and no new revision.
  - `a re-run makes no call`. A second `cleanOnce` gives `cases 0`.
- [ ] **Step 2: Run them and confirm they fail.** Run `node --test test/clean.test.ts`.
- [ ] **Step 3: Implement `src/pipeline/clean.ts` and write `prompts/clean/v1.md`.**
- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test test/clean.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(clean): cleaning agent proposes typed edits; code checks, applies or holds them`.

### Task 5: CLI

**Files:**
- Modify: `src/cli.ts`

**Interfaces:**
- Consumes: Tasks 2–4, and the existing `human(args)` and `positional(args)`.
- Produces these commands. Every edit needs `--reason`.

  | Command | Output |
  |---|---|
  | `fiber clean [--limit N] [--prompt vN]` | `clean: C cases, K calls, P proposed, A applied, H pending, D dropped, E errors, cost_usd X`, then `reextract: S subjects, R retracted, F filed` |
  | `fiber clean pending` | One line per pending proposal: id, edit, args, reason |
  | `fiber clean approve ID --reason TEXT` and `fiber clean reject ID --reason TEXT` | The decision and the result |
  | `fiber revisions [--limit N] [--actor A]` | Newest first. Each line has id, time, actor, edit, target, reason, and `undone` when set. Default limit 30 |
  | `fiber undo REVISION --reason TEXT` | `undid revision N (revision M)` |
  | `fiber edit merge SURVIVOR LOSER`, `edit retract-edge EDGE`, `edit rename ENTITY NAME`, `edit span-speaker SPAN PERSON\|none`, `edit noise SPAN LABEL` and `edit reextract CLAIM` | Each prints its revision id |

  Add all of them to the usage line.
- [ ] **Step 1: Smoke test against a scratch schema.** Create a scratch database with `createdb fiber_p6_scratch`, then run `DATABASE_URL=postgres://localhost:5432/fiber_p6_scratch node src/cli.ts migrate`. Then:
  1. run `edit rename` on a seeded entity;
  2. run `revisions`;
  3. run `undo`;
  4. run `revisions` again.

  Expected: 2 revisions, and the first is marked `undone`. Drop the scratch database afterwards.
- [ ] **Step 2: Commit** with `feat(cli): clean, revisions, undo and typed edit commands`.

### Task 6: Monitor

**Files:**
- Modify: `web/lib/monitor.ts` (`COUNTS` only), `web/components/PipelineFlow.tsx` (the `clean` spec and the `clean→publish` link only)

**Interfaces:**
- Produces these new `totals` keys:
  - `clean_applied`: `revisions` whose `edit` is not `undo` (agent and human edits alike);
  - `clean_dropped`: `proposals` with `status 'dropped'`;
  - `clean_pending`: `proposals` with `status 'pending'`;
  - `clean_undone`: `revisions` with `undone_at` set;
  - `reextracted`: claims with `reextract` set and `status 'retracted'`;
  - `last_clean_at`: the latest of `proposals.created_at` and `revisions.created_at`, in epoch ms.
- The node gets these values:
  - `tone: v("clean_pending") ? "warn" : "live"`;
  - status `"{clean_pending} waiting for a person"`, or `"live"`;
  - detail `"{clean_applied} applied · {clean_dropped} dropped · {clean_undone} undone"`;
  - `lastAt: t.last_clean_at`.

  The link becomes `live("clean", "publish", "t", "bl", "{reextracted} re-extracted")`.
- [ ] **Step 1: Check the query.** Copy `COUNTS` to the scratchpad and run it with `psql fiber -f` after `node src/cli.ts migrate`. Expected: one row, and the new keys are non-null.
- [ ] **Step 2: Type-check.** Run `pnpm --dir web exec tsc --noEmit`. Expected: no errors.
- [ ] **Step 3: Check the page.** Load `/monitor` from the worktree's dev server on a free port. Expected: the clean node is solid with its counts, and the other nodes are unchanged.
- [ ] **Step 4: Commit** with `feat(monitor): clean stage live`.

### Task 7: Real run and report

- [ ] **Step 1: Migrate.** Check `pg_stat_activity` for a running pipeline. Then run `node src/cli.ts migrate`.
- [ ] **Step 2: Prove undo on the dev graph.** Do this before any agent run:
  1. Save the digest query from Task 2's helper as `$SCRATCH/digest.sql`.
  2. Record the digest.
  3. As a human, run `edit retract-edge` on one `about` edge, `edit noise` on one stream span, `edit merge` on two live claims with a stance match, and `edit reextract` on one claim.
  4. Run `undo` on each of the four, newest first.
  5. Expected: the digest is equal again. If it isn't, stop and fix it before Step 3.
- [ ] **Step 3: Run the agent.** Run `node src/cli.ts clean --limit 10`. Record the cases, proposed, applied, pending and dropped (with reasons, from `proposals`), the re-extracted subjects, and the claims retracted and filed.
- [ ] **Step 4: Check by hand.** Read at least 3 applied edits with `fiber revisions --actor clean` and `/api/claims`. Each must be right against its source text. Undo any wrong one with `fiber undo`, and count it.
- [ ] **Step 5: Record the numbers** under "Run 2026-12-06" at the bottom of this plan, then add the follow-ups.
- [ ] **Step 6: Run the full suite** with `pnpm test`. Expected: all pass. Commit with `docs(plan): phase 6 run numbers`.

## Not in this plan

- **A `retract_claim` edit.** A wrong claim is re-extracted with its lesson in context, not deleted by the agent. Add the edit if re-extraction keeps filing the same failure.
- **Merging two entity rows into one row.** `alias_of` already joins them for every reader.
- **Agent cases built from `reextract` claims, or from unverified speaker spellings** (the 5 open names from phase 4). The graph has no evidence that the agent could check a spelling against, so a person gives it.
- **Promoting the `clean` prompt from an eval.** There is no labeled set for edits yet. Precision is checked by hand in Task 7. Build the set from Task 7's applied and undone edits.

## Run 2026-12-06

These runs were against the dev database `fiber`, with no other pipeline loop running. `node src/cli.ts migrate` applied `024_cleaning.sql`.

**Undo was checked on the dev graph first.** I made five human edits with the CLI: `retract-edge` on edge 555, `noise` on span 387 (`promo`), `merge` of claims 250 and 252, `reextract` on one claim, and `rename` of `p:dani-burger`. The graph digest changed. Undoing revisions 10 through 6, newest first, brought the digest back to its starting value, `0da71e7f30a63ba6b11bd99223d02ba9`.

**Agent runs.** I ran `node src/cli.ts clean --limit 10` twice, and ran `fiber review` after each run to score the re-filed claims.

| | Run 1 | Run 2 |
|---|---|---|
| Cases (all `claim`; 0 `entities` cases, since phase 4 aliased the misspellings) | 10 | 10 |
| Edits proposed | 9 | 7 |
| Applied | 9 (`reextract_claim` ×9) | 7 (`reextract_claim` ×5, `retract_edge` ×2) |
| Pending for a person | 0 | 0 |
| Dropped by code checks | 0 | 0 |
| Cases with no edit | 1 | 3 |
| Subjects re-extracted | 7 (9 flagged claims retracted, 9 filed) | 4 (5 retracted, 8 filed) |
| Review of the re-filed claims | 5 of 9 pass (all 9 flagged claims had failed) | 6 of 8 pass (pass 0.75) |
| Cost (clean, re-extraction and review) | $0.22 + $0.09 | $0.17 + $0.06 |

The agent proposed nothing that a code check dropped. Its answers stayed inside the prompt's rules: every text failure (`grounded`, `faithful`, `target`, `prediction`) got `reextract_claim`, and only `entities` failures got `retract_edge`. Agent edits undone: 0, because no applied edit was found wrong. Revisions undone in all: 5, all from the undo check.

**Checked by hand:**

- **Claims 202, 198, 194 and 203 (re-extracted).** Each new claim drops exactly what the review flagged:
  - 271 no longer says "dormant for 17 years";
  - 269 says "$53,100, after hitting its lowest level since August 2024";
  - 266 no longer gives the September date;
  - 272 no longer says the weaknesses affect Bitcoin and Ethereum.
- **Proposal 16 (`retract_edge` 561).** It removed `o:bitgo-holdings` from claim 183. The cited span never names BitGo: Gould "declined to discuss the specific case". This is correct.
- **Proposal 10 (`retract_edge` 921).** It removed `cg:tether` from claim 273. USDT is only how Next Technology was paid. `o:next-technology-holding` and `cg:bitcoin` remain. This is correct.

**Found in the run, and fixed.** A re-filed claim that fails review again would be flagged again, so one source could loop through the arguments agent without limit. The fix is `ClaimCase.reread`: `checkEdit` now drops `reextract_claim` when the claim's source was already re-read once, and the message tells the agent so. In run 2, the 4 re-read claims that failed again got `retract_edge` or no edit.

Tests: `pnpm test` passed 192 of 192, including regression tests for the review fixes below.

**Branch review.** A fresh review of the whole branch found 1 critical and 3 important issues. All are fixed, together with 2 minor issues that were re-graded by their effect:

- **A stream window whose every turn was marked noise made `reextractOnce` throw on every pass.** This stopped `fiber pipeline` before resolution, and `fiber clean` failed every time. Such a window's claims are now retracted with no call, and each subject is read in its own try/catch.
- **Undoing a merge left behind what the loser had absorbed from an earlier merge.** `unmerge` now retracts copies from the loser's whole merge chain.
- **`reassignSpan` on a turn with no speaker added no voice and flagged no claim.** It now does both.
- **Undo after re-extraction, and overwritten flags.** The undo of a noise or speaker edit is refused once its flagged claims were re-extracted. A flag that an earlier edit set is no longer overwritten or cleared.
- **Unrelated articles were re-read** (re-graded). A merge survivor that cites a span only through a merge copy is no longer flagged, so a noise or speaker edit no longer re-reads an unrelated article.
- **Flagged claims still went to the agent** (re-graded). Claims already flagged for re-extraction are no longer cases.

### Follow-ups

- **The judge still fails 4 re-filed claims, on `entities` and `prediction`.** They can't be re-read again. The 2 that failed on `entities` are left for `retract_edge` in a later run. The ones that failed on `prediction` need a person, or a promoted arguments prompt.
- **No `entities` case has met real data yet.** The first new speaker-made misspelling will test `add_alias` and its approval path.
- **No labeled set exists for edits.** Seed one from the 16 applied proposals above.
- **Deferred review minors:**
  - Undo replays stored `voices` edge ids rather than recomputing them.
  - A proposal is stored as `applied` before its edit runs.
  - No per-subject lock exists between `fiber clean` and a `fiber pipeline` loop.
  - Undoing a `retract_edge` of a merge copy, after that merge was undone, brings the copy back.
