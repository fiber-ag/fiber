# Phase 4: Identity Memory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A voice heard in one stream is recognised in the next one by its voiceprint. Two entity rows that are the same person are joined by `alias_of`, and every reader follows the join. A person can add or retract an alias, or retract a wrong speaker link, from the CLI, and each such edit is a revision that can be read.

**Architecture:** The speech service persists each session's voice centroids and serves them at `GET /sessions/{id}/voices`. `pullStreams` stores them in `session_voices`. A new code stage, `matchVoices`, compares each unlinked voice with stored `voiceprints` by cosine similarity. A confident match names the voice with no call. A weak match stores its top candidates, and the `speaker` agent (prompt `v2`) gets them. Voiceprints are written only from links that the transcript or a person evidenced, never from a voiceprint match, so a wrong match cannot reinforce itself. `loadAliases` and `speakerEntity` follow `alias_of` to the canonical entity, so triage, entity recognition (4a) and speaker linking all read through it. Identity edits live in `src/identity.ts`. Each one writes a `revisions` row in the same transaction, so phase 6's cleaning agent can call the same functions with `actor = 'clean'` and a `call_id`.

**Tech Stack:** Node 26 native TypeScript, `node:test`, Postgres 16 via `pg`. Python 3.12, FastAPI, numpy and sqlite in `speech/`. Next.js 16 (`web/`, monitor only).

**Spec:** `docs/superpowers/specs/2026-12-05-agent-pipeline-design.md`: "Memory → Identity memory", stage 3 in the pipeline table, and "Revisions and the cleaning agent". The follow-ups come from `docs/superpowers/plans/2026-12-05-phase-2-streams.md` ("Follow-ups").

## Global Constraints

- Postgres 16 with `pg_trgm` only: no pgvector. Embeddings are `real[]`, and cosine is computed in TypeScript. No new npm or Python dependencies.
- Models only through `src/llm.ts`. Code computes every number (similarity, confidence, counts). The model never writes one.
- A draft that fails a check is dropped, with its reason in `llm_calls.dropped`. It is never repaired.
- A prompt file is frozen once calls exist for its version: `prompts/speaker/v1.md` stays, and changes go in `v2.md`. The defaults stay arguments `v4`, `stream-v3` and review `v2`.
- Migration `db/migrations/022_identity.sql`. 023 belongs to phase 7.
- Never read or print `.env`. Real runs use `node src/cli.ts …`.
- Tests: `node --test test/<file>.test.ts`, one file at a time, each test in its own schema through `test/schema.ts` `withSchema`. Speech tests: `PYTHONPATH=src uv run --no-project --with pytest --with numpy --with fastapi --with httpx --with uvicorn --with yt-dlp python -m pytest tests/` from `speech/`, because local `uv run` needs torch.
- Shared dev database `fiber`: run only this phase's commands, and never start a `fiber pipeline` loop while another runs. Check `pg_stat_activity` first.
- Branch `feat/phase-4-identity`. Commit only: no push and no merge.
- `web/`: edit only `web/lib/monitor.ts` (`COUNTS`) and, in `web/components/PipelineFlow.tsx`, the `identity` node and its `identity→publish` link.

## Decisions for review

1. **The misspelled-name "duplicates" are single rows today.** The dev database has 21 speaker-made people and no second row for any of them, so nothing can be merged yet. The merge is therefore an alias to a correctly spelled entity: `fiber alias add p:parmi-olson p:parmy-olson --name "Parmy Olson"` creates the target and joins the misspelled row to it. Proposed list (the real spellings of Bloomberg staff, from memory, so please confirm or correct):
   - `p:parmi-olson` → Parmy Olson
   - `p:dani-berg` → Dani Burger
   - `p:subrat-patniak` → Subrat Patnaik
   - `p:winnie-sue` → Winnie Hsu
   - `p:emily-nicole` → Emily Nicolle

   I leave Ali El-Khafarani, Catherine Ogundia, Yuri Ritsinkov, James Thierry and Olivia Levier alone unless you name the right spelling.
2. **An alias moves the data, not only the readers.** `addAlias(from, to)` adds the `alias_of` edge and, in the same transaction, moves `from`'s identity data to `to`:
   - spans' `person_id`
   - `stream_speakers.entity_id`
   - `voiceprints`
   - `span_mentions`
   - `voices` and `about` edges (the old edge is retracted and a copy is added with `meta.alias_from`)

   The feed and `/api/claims` then show one person with no change to `web/`. The revision stores every moved id, so `retractAlias` puts back exactly what it moved.
3. **`revisions` is created here, in 022,** with the columns the spec names. Phase 6 writes to the same table. It is not undone by a generic "apply `before`" yet: each edit in this phase has its own retract function.
4. **Voiceprints are built only from evidenced links.** A voiceprint comes from a link whose method is `transcript` (the agent named the voice from transcript words) or `human`. A voice matched by voiceprint is not added back, so one wrong match cannot pull later voices toward it.
5. **Thresholds are guesses until there is data.** `MATCH = 0.75` with a margin of `0.05` over the next person names the voice. `WEAK = 0.55` sends the top 3 candidates to the agent. `MIN_N = 3` diarization windows are needed before a voice is matched or stored. The speech service already uses 0.7 inside one session. Across sessions the audio changes, so these numbers come out of the first real sessions, and each is a `ponytail:` knob.
6. **The existing 4 Bloomberg sessions have no embeddings.** The service kept them in memory and never stored them. Voiceprint numbers need the new speech service deployed on the GPU host and a live session. Deploying the service is your call: I will not touch the GPU host unless you say so. Without it, the real run reports aliases and merges, and voiceprints as 0 with that reason.
7. **A retracted speaker link stays retracted.** `stream_speakers` gains `retracted_at`, `method` and `confidence`. `assignSpeakers`, `matchVoices` and the agent's upsert skip a retracted or `human` row, so the next pass cannot put a wrong link back. Claims from the moved spans get `claims.reextract` (the reason). Nothing re-runs them in this phase.
8. **The speaker agent is called once per weak voice.** A voice with candidates triggers a `speaker` call even when `namerDecision` would skip. Its `session_voices.asked_call_id` is then set, so it is not asked again.

## Review Focus

1. **A voice heard for a few seconds** (`n < MIN_N`) is neither matched nor stored as a voiceprint. Test in Task 4.
2. **Two people both above `MATCH` within the margin** go to the agent as candidates and are not auto-named. Test in Task 4.
3. **A voiceprint from the same session** is never a candidate for that session's voices. The service already keeps one session's voices apart. Test in Task 4.
4. **Alias chains and cycles.** `alias add a b` when `b` is already an alias of `c` joins `a` to `c`. `alias add c a` after `a → c` is refused, and so is a second alias from `a`. Test in Task 6.
5. **A speech service without `/voices`** (an old deployment answering 404) still pulls segments, and the session stays healthy. Test in Task 2.

---

## File structure

| File | Responsibility |
|---|---|
| `speech/src/fiber_speech/{speakers,store,sessions,app}.py` | Persist registry centroids per session, restore them on resume, serve `/voices` |
| `db/migrations/022_identity.sql` | `session_voices`, `voiceprints`, `revisions`, `stream_speakers` provenance columns, `claims.reextract` |
| `src/speech.ts` | Pull voices with segments |
| `src/registry.ts`, `src/speakers.ts`, `src/pipeline/speaker.ts` | Read side: `loadAliases` follows `alias_of`; `stripTitles`; `speakerEntity` follows `alias_of` |
| `src/pipeline/voiceprints.ts` | `cosine`, `matchVoices`, `storeVoiceprints` |
| `src/pipeline/speaker.ts`, `prompts/speaker/v2.md` | Weak candidates into the agent; confidence and method on links |
| `src/identity.ts`, `src/cli.ts` | Typed edits with revisions: `addAlias`, `retractAlias`, `retractSpeaker`; the `alias` and `speaker` commands |
| `src/pipeline/run.ts` | `matchVoices` and `storeVoiceprints` in the stream stages |
| `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx` | The `identity` node goes live |

---

### Task 1: Speech service keeps and serves voice embeddings

**Files:**
- Modify: `speech/src/fiber_speech/speakers.py`, `store.py`, `sessions.py`, `engine.py` (`Engine.open` takes the restored voices), `app.py`
- Test: `speech/tests/test_speakers.py`, `speech/tests/test_api.py`

**Interfaces:**
- Produces:
  - `Registry.snapshot() -> dict[str, tuple[np.ndarray, int]]`: label `S<k>` to (centroid, count).
  - `Registry.restore(voices: dict[str, tuple[np.ndarray, int]])`: puts centroids back at index `k-1`, so labels continue after a restart instead of starting again at S1.
  - `Store` table `voices (session_id, speaker, embedding blob /* float32 bytes */, n, primary key (session_id, speaker))`, with `save_voices(sid, snapshot)` (upsert) and `voices(sid) -> list[dict]` returning `{"speaker", "n", "embedding": list[float]}`, ordered by speaker.
  - `Manager.run` saves the snapshot after each chunk that diarized. `Engine.open(voices)` restores it.
  - `GET /sessions/{sid}/voices` returns the list (404 for an unknown session).

- [ ] **Step 1: Write the failing tests.**
  - `test_snapshot_and_restore_keep_labels`: assign two unit vectors, take `snapshot()`, `restore` it into a new `Registry`, then `assign({"a": <near S2's vector>})` returns `{"a": "S2"}`, and a new far vector gets `S3`.
  - In `test_api.py`, `test_voices_endpoint`: after `store.save_voices(sid, {"S1": (np.ones(4), 3)})`, `GET /sessions/{sid}/voices` returns `[{"speaker": "S1", "n": 3, "embedding": [1.0, 1.0, 1.0, 1.0]}]`. An unknown sid returns 404.
- [ ] **Step 2: Run them and confirm they fail.** Run `uv run --no-project --with pytest --with numpy --with fastapi --with httpx python -m pytest tests/test_speakers.py tests/test_api.py` in `speech/`. Expected: FAIL on the missing `snapshot` and route.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the whole speech suite.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(speech): persist voice embeddings per session and serve /voices`.

### Task 2: Migration 022 and pulling voices

**Files:**
- Create: `db/migrations/022_identity.sql`
- Modify: `src/speech.ts` (`pullSession`), `test/stream.test.ts`

**Interfaces:**
- Produces this schema:

```sql
create table session_voices (
  session_id    uuid not null references stream_sessions,
  label         text not null,
  embedding     real[] not null,
  n             int not null,
  candidates    jsonb,            -- [{person_id, name, similarity}] from matchVoices, null when none
  asked_call_id bigint references llm_calls,
  updated_at    timestamptz not null default now(),
  primary key (session_id, label)
);
create table voiceprints (
  id         bigserial primary key,
  person_id  text not null references entities,
  embedding  real[] not null,
  session    uuid not null references stream_sessions,
  label      text not null,
  n          int not null,
  created_at timestamptz not null default now(),
  unique (person_id, session)
);
create table revisions (
  id           bigserial primary key,
  target_table text not null,
  target_id    text not null,
  before       jsonb,
  after        jsonb,
  actor        text not null,          -- 'human:<git user>' or an agent id
  call_id      bigint references llm_calls,
  reason       text not null,
  created_at   timestamptz not null default now(),
  undone_at    timestamptz
);
alter table stream_speakers
  add column confidence   real check (confidence between 0 and 1),
  add column method       text check (method in ('transcript', 'voiceprint', 'agent+voiceprint', 'human')),
  add column retracted_at timestamptz;
alter table claims add column reextract text;
create index edges_alias on edges (src_id) where rel = 'alias_of' and retracted_at is null;
```

- `pullSession` then calls `GET /sessions/{remote}/voices` and upserts `session_voices` on `(session_id, label)`, setting `embedding`, `n` and `updated_at`. A `SpeechError` with status 404 is ignored. The returned summary line adds `, N voices`.

- [ ] **Step 1: Write the failing test** in `test/stream.test.ts`: `pullStreams stores voices, and a service without /voices still pulls segments`. The fake speech answers `/voices` with `[{speaker:'S1', n:4, embedding:[1,0,0]}]`. Expected: one `session_voices` row with `embedding` `[1,0,0]` and `n` 4. A second fake throws `new SpeechError(404, …)` for `/voices`. Expected: segments are still stored and the session keeps its status.
- [ ] **Step 2: Run it and confirm it fails.** Run `node --test test/stream.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the migration and implement the pull.**
- [ ] **Step 4: Run it and confirm it passes.** Then run `node --test test/graph-schema.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(identity): migration 022 and voices pulled with segments`.

### Task 3: Read side, alias_of followed, and titles stripped

**Files:**
- Modify: `src/registry.ts` (`loadAliases`), `src/speakers.ts` (export `stripTitles`), `src/pipeline/speaker.ts` (`speakerEntity`)
- Test: `test/registry.test.ts`, `test/speaker.test.ts`

**Interfaces:**
- Produces:
  - `canonical(db: Db | pg.PoolClient, id: string): Promise<string>` in `src/registry.ts`. It follows active `alias_of` edges to the end of the chain, with at most 10 hops.
  - `loadAliases(db)` returns each alias row with `entity_id` replaced by its canonical id. It uses a recursive CTE over active `alias_of` edges. The mapping from mention to entity therefore happens once, and triage, 4a and `personNames` all get it.
  - `stripTitles(name: string): string` removes leading words that are in `TITLES` (case-insensitive, trailing `.` ignored). `"Dr. Lisa Cook"` gives `"Lisa Cook"`. `"Vice President Kamala Harris"` gives `"Kamala Harris"`. `"Prime"` alone stays `"Prime"`, because it never strips the last word.
  - `speakerEntity` applies `stripTitles` before the two-word rule, and returns `canonical(found.id)` with the found row's confidence.

- [ ] **Step 1: Write the failing tests.**
  - `loadAliases follows alias_of`: aliases `Parmi Olson → p:parmi-olson` and `Parmy Olson → p:parmy-olson`, plus an edge `p:parmi-olson alias_of p:parmy-olson`. `buildMatcher(await loadAliases(db))('Parmi Olson said')` gives `entity_id: 'p:parmy-olson'`. A retracted edge is not followed.
  - In `test/speaker.test.ts`: `speakerEntity(db, 'Dr. Lisa Cook', …)` with registry person `p:lisa-cook` gives `{ id: 'p:lisa-cook', confidence: 0.9 }`. `speakerEntity(db, 'Parmi Olson', …)` after the alias gives `p:parmy-olson`, and no new entity is created.
- [ ] **Step 2: Run them and confirm they fail.** Run `node --test test/registry.test.ts`, then `node --test test/speaker.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and confirm they pass,** and run `node --test test/triage.test.ts` and `node --test test/speakers.test.ts`.
- [ ] **Step 5: Commit** with `feat(identity): readers follow alias_of; speaker names lose titles`.

### Task 4: Voiceprint matching in code

**Files:**
- Create: `src/pipeline/voiceprints.ts`, `test/voiceprints.test.ts`
- Modify: `src/pipeline/speaker.ts` (`assignSpeakers`), `src/pipeline/run.ts`

**Interfaces:**
- Consumes: the `session_voices`, `voiceprints` and `stream_speakers` columns from Task 2, and `canonical` from Task 3.
- Produces:
  - `MATCH = 0.75`, `MARGIN = 0.05`, `WEAK = 0.55`, `MIN_N = 3`, `TOP = 3`.
  - `cosine(a: number[], b: number[]): number`, which returns 0 when either norm is 0.
  - `rankPeople(voice: number[], prints: { person_id: string; name: string; embedding: number[] }[]): { person_id: string; name: string; similarity: number }[]`. It returns the best similarity per person, sorted in descending order, with `similarity` rounded to 3 decimals.
  - `matchVoices(db): Promise<{ matched: number; weak: number }>`. It takes the `session_voices` rows with `n >= MIN_N` and no `stream_speakers` row that has an `entity_id`, a `retracted_at` or `method = 'human'`. It ranks them against voiceprints whose `session` is a different session, with `person_id` read through `canonical`. Then:
    - When the top similarity is `>= MATCH` and beats the second by `>= MARGIN`, it upserts `stream_speakers` with `name` (the entity's name), `entity_id`, `confidence` (the similarity), `method 'voiceprint'`, `call_id null` and `evidence 'voiceprint <sim> to <person_id> (<n> windows)'`, and clears `candidates`.
    - When the top similarity is `>= WEAK`, it sets `candidates` to the top `TOP`.
    - Otherwise it sets `candidates` to null.
  - `storeVoiceprints(db): Promise<{ stored: number }>`. For each `stream_speakers` row with an `entity_id`, `method in ('transcript','human')`, no `retracted_at`, and a `session_voices` row with `n >= MIN_N`, it upserts `voiceprints` on `(person_id, session)` with that row's `embedding`, `label` and `n`.
  - `assignSpeakers`:
    - It sets `confidence` and `method 'transcript'` when it links a name, from `speakerEntity`.
    - It skips rows with `retracted_at`.
    - It copies `ss.confidence` into `spans.person_confidence`, in place of the fixed `case`.
  - `run.ts` stream order: episodes, noise, `matchVoices`, `nameStreamSpeakers`, `assignSpeakers`, `storeVoiceprints`, windows. `StreamSummary` gains `voices: { matched; weak; stored }`.

- [ ] **Step 1: Write the failing tests** in `test/voiceprints.test.ts`:
  - `cosine and rankPeople`: `cosine([1,0],[1,0]) = 1`, and `cosine([0,0],[1,0]) = 0`. Two prints of one person give one ranked entry with the better similarity.
  - `a confident voice is named with no call, and its spans get the similarity as confidence`: a print for `p:guy-johnson` from session A is `[1,0,0]`, and session B's voice S2 is `[0.95,0.1,0]` with `n 5`. After `matchVoices`, then `assignSpeakers`, the conversation span by S2 has `person_id 'p:guy-johnson'`, a `person_confidence` equal to the rounded cosine, and evidence starting `voiceprint`. There are no `llm_calls` rows.
  - `weak and ambiguous voices get candidates, not names`: two prints at similarity 0.80 and 0.78 give no `stream_speakers` row and give `candidates` of length 2. A voice at 0.6 gets one candidate. A voice at 0.3 gets null.
  - `short voices and same-session prints are ignored`: a voice with `n 2` is untouched. A print from the voice's own session is not a candidate.
  - `voiceprints come only from evidenced links`: a `transcript` link stores one print, and running it again updates the print in place (still one row). A `voiceprint` link stores none.
- [ ] **Step 2: Run them and confirm they fail.** Run `node --test test/voiceprints.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and confirm they pass,** with `node --test test/speaker.test.ts` and `node --test test/pipeline.test.ts`.
- [ ] **Step 5: Commit** with `feat(identity): voiceprint matching names confident voices in code`.

### Task 5: Weak matches go to the speaker agent

**Files:**
- Create: `prompts/speaker/v2.md` (a copy of v1 plus a "Voiceprint candidates" section)
- Modify: `src/pipeline/speaker.ts`, `test/speaker.test.ts`

**Interfaces:**
- Consumes: `session_voices.candidates` and `asked_call_id` (Task 4).
- Produces:
  - `SPEAKER_PROMPT = 'v2'`.
  - `SpeakerInput` gains `candidates: Record<string, { person_id: string; name: string; similarity: number }[]>`, limited to labels in the transcript.
  - The message adds the following block, after the known names:

    ```
    Voiceprint candidates (similarity from code):
    - S3: Guy Johnson 0.62, Lisa Mateo 0.58
    ```

  - Call decision: `namerDecision(...).call`, **or** any label in `labels` has `candidates` and a null `asked_call_id`.
  - The store has a new rule. A proposal whose name, after `stripTitles` and compared case-insensitively, equals a candidate's name for its label is kept when its evidence is verbatim transcript text (`normalize(transcript).includes(normalize(evidence))`). Its evidence need not contain the name. It is written with `entity_id` set to the candidate's `person_id`, `confidence` set to the candidate's similarity, and `method 'agent+voiceprint'`. Every other proposal keeps the v1 rule, with `method 'transcript'`.
  - The store sets `asked_call_id = callId` for every label it sent candidates for.
  - The upsert does not overwrite a row with `method 'human'` or with `retracted_at`. Such a proposal is dropped with `label Sn: set by a person`.

The v2 prompt adds this rule: "When a label has voiceprint candidates, name it as one of them only if the transcript fits (the role, how others address the voice, the topic). Give the transcript words that support it as evidence. If nothing in the transcript fits, leave the label out."

- [ ] **Step 1: Write the failing test** `a weak voice is sent once with its candidates and confirmed by the agent`. S3 has candidates `[{p:guy-johnson, Guy Johnson, 0.62}]` and the fresh text names nobody. The first pass makes 1 call, and its `input` contains `S3: Guy Johnson 0.62`. The agent answers S3 = Guy Johnson, with the evidence `"Over to you in London."` (verbatim, no name). The row then has `entity_id 'p:guy-johnson'`, `confidence 0.62` and `method 'agent+voiceprint'`. After new segments, the next pass makes 0 calls. A proposal for a `human` row is dropped with `label S1: set by a person`.
- [ ] **Step 2: Run it and confirm it fails.** Run `node --test test/speaker.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run it and confirm it passes.** Then run `node --test test/pipeline.test.ts`. Expected: PASS. Update its fake `speaker` answer only if the message text is asserted.
- [ ] **Step 5: Commit** with `feat(identity): speaker v2 weighs voiceprint candidates`.

### Task 6: Identity edits with revisions, and the CLI

**Files:**
- Create: `src/identity.ts`, `test/identity.test.ts`
- Modify: `src/cli.ts`

**Interfaces:**
- Consumes: `canonical` (Task 3), `addEdge` (`src/graph.ts`), `transaction` (`src/db/pool.ts`).
- Produces:
  - `type Actor = { actor: string; reason: string; call_id?: string | null }`.
  - `addAlias(db, from: string, to: string, a: Actor & { name?: string }): Promise<{ edgeId: string; revisionId: string; moved: { spans: number; edges: number; speakers: number; voiceprints: number; mentions: number } }>`.
    - It first resolves `to` through `canonical`.
    - When `to` does not exist and `name` is given, it creates `to` with the type of `from` and `meta {origin:'human'}`.
    - It throws when either entity is missing, when the types differ, when `from === to` (after `canonical`), when `from` already has an active `alias_of`, or when `canonical(to) === from` (a cycle).
    - In one transaction, it adds the `alias_of` edge (`confidence 1`, `meta {reason, actor}`, `call_id`) and moves the data in Decision 2. `span_mentions` conflicts on `(span_id, to)` are resolved by deleting the `from` row.
    - It writes a revision: `target_table 'edges'`, `target_id` the edge id, `before { spans: [ids], speakers: [[session,label]], voiceprints: [ids], mentions: [span ids], edges: [retracted ids] }`, `after { edges: [new ids] }`.
  - `retractAlias(db, from: string, a: Actor): Promise<boolean>`. It finds the active `alias_of` from `from` and its revision. It retracts the alias edge and the `after.edges`. It re-inserts copies of `before.edges` (active again). It points the listed spans, speaker rows and voiceprints back to `from`, but only where they still point to `to`. It re-inserts the listed `span_mentions`. It marks the add revision `undone_at` and writes its own revision. It returns `false` when there is no alias.
  - `retractSpeaker(db, session: string, label: string, a: Actor & { to?: string | null }): Promise<{ spans: number; voices: number; claims: number }>`. It needs a linked `stream_speakers` row and throws otherwise. In one transaction:
    - With `to`: it sets `entity_id = canonical(to)`, `method 'human'`, `confidence 1` and `evidence = reason`. With no `to`: it sets `retracted_at = now()`.
    - The session's spans with that `voice_label` and the old `person_id` get the new person (or null), `person_confidence 1` (or null), `person_evidence = reason` and `person_call_id = call_id`.
    - For each claim with an active `evidenced_by` edge to those spans with `meta->>'attribution' = 'primary'`, it retracts the old person's `voices` edge and, when `to` is given, adds a `voices` edge from `to` with `meta {reassigned_from}`.
    - It sets `claims.reextract = 'speaker <label> of <session> retracted from <old>'` on those claims while they are `live`.
    - It deletes the old person's `voiceprints` row for that session.
    - It writes one revision: `target_table 'stream_speakers'`, `target_id '<session>:<label>'`, `before` the old row, the span ids, the edge ids and the voiceprint row; `after` the new row and the new edge ids.
  - CLI commands, with `actor = 'human:' + (git config user.name)`, or `human` when that is unset. A missing `--reason` is an error.
    - `fiber alias add FROM TO --reason TEXT [--name NAME]` prints `alias_of FROM -> TO: moved N spans, M edges …`.
    - `fiber alias retract FROM --reason TEXT`.
    - `fiber alias list` prints each active alias with its reason.
    - `fiber speaker retract SESSION LABEL --reason TEXT [--to PERSON]` prints `spans N, voices M, claims marked K`.

- [ ] **Step 1: Write the failing tests** in `test/identity.test.ts`:
  - `addAlias moves a misspelled speaker to the right person, and retractAlias puts it back`. Seed `p:parmi-olson` (origin speaker), one stream span with that `person_id`, a claim with `voices` from it and an `evidenced_by` edge to the span, and a `stream_speakers` row. Then run `addAlias(db, 'p:parmi-olson', 'p:parmy-olson', { name: 'Parmy Olson', … })`. Expected:
    - the span, the speaker row and the active `voices` edge point to `p:parmy-olson`;
    - the old `voices` edge has `retracted_at`;
    - one `revisions` row exists;
    - the `claims.ts` read (`select … from edges where rel='voices' and retracted_at is null`) gives one speaker.

    After `retractAlias`, every one of those is back on `p:parmi-olson`, the alias edge is retracted, and there are 2 revisions, the first with `undone_at`.
  - `alias chains and cycles`: after `a → c`, `addAlias(b, a)` makes the edge `b → c`. `addAlias(c, a)` throws `cycle`. A second `addAlias(a, x)` throws `already an alias`. A person to an asset throws `type`.
  - `retractSpeaker moves spans and voices, and marks claims; later passes keep it`. Retract S1 → `p:lisa-mateo`, with the reason `misheard`. Expected:
    - the spans are on `p:lisa-mateo` with confidence 1;
    - the `voices` edge has moved;
    - `claims.reextract` is set;
    - a `reported` claim from the same span is unchanged.

    Then `assignSpeakers`, `matchVoices` and a speaker agent proposal for S1 change nothing. A retraction with no `to` leaves the spans' `person_id` null, and `assignSpeakers` does not link them again.
- [ ] **Step 2: Run them and confirm they fail.** Run `node --test test/identity.test.ts`.
- [ ] **Step 3: Implement `src/identity.ts` and the CLI commands.**
- [ ] **Step 4: Run them and confirm they pass.** Run `node --test test/identity.test.ts`, then `node --test test/voiceprints.test.ts`.
- [ ] **Step 5: Commit** with `feat(identity): alias and speaker edits with revisions, and their CLI`.

### Task 7: Monitor

**Files:**
- Modify: `web/lib/monitor.ts` (`COUNTS` only), `web/components/PipelineFlow.tsx` (the `identity` spec and the `identity→publish` link only)

**Interfaces:**
- Produces new `totals` keys:
  - `voiceprints`: distinct `person_id` in `voiceprints`.
  - `voice_matched`: `stream_speakers` with `method = 'voiceprint'` and no `retracted_at`.
  - `voice_asked`: `session_voices` with `asked_call_id` set.
  - `aliases`: active `alias_of` edges.
  - `identity_edits`: `revisions` rows whose `target_table` is `edges` or `stream_speakers`.
  - `last_identity_at`: the latest of `voiceprints.created_at`, `revisions.created_at` and `session_voices.updated_at`, in epoch ms.
- The node becomes `tone: "live"`, `status: "live"`, detail `"{voiceprints} voiceprints · {aliases} aliases"` and `lastAt: t.last_identity_at`. The link becomes `live("identity", "publish", "t", "bl", "{voice_matched} by voice · {voice_asked} asked")`.

- [ ] **Step 1: Check the query.** Copy `COUNTS` to the scratchpad and run it with `psql fiber -f`, after `node src/cli.ts migrate`. Expected: one row, with each new key non-null.
- [ ] **Step 2: Type-check.** Run `pnpm --dir web exec tsc --noEmit`. Expected: no errors.
- [ ] **Step 3: Check the page.** Load `/monitor` in the worktree's dev server on a free port. Expected: the identity node is solid with counts, and the other nodes are unchanged.
- [ ] **Step 4: Commit** with `feat(monitor): identity stage live`.

### Task 8: Real run and report

- [ ] **Step 1: Migrate.** Check `pg_stat_activity` for a running pipeline. Then run `node src/cli.ts migrate`.
- [ ] **Step 2: Merge the duplicates** from Decision 1 (the confirmed list) with `node src/cli.ts alias add … --name … --reason "speech-to-text misspelling"`. Then run `node src/cli.ts alias list`.
- [ ] **Step 3: Re-link existing links through the new code.** If no other loop is running, run `node src/cli.ts pipeline --once --streams`. It runs `matchVoices` (no voices yet), `assignSpeakers` (confidence now comes from `stream_speakers`) and `storeVoiceprints`.
- [ ] **Step 4: Voiceprints, if you approve deploying the speech service (Decision 6).** Deploy `speech/` to the GPU host following `speech/README.md`, let one live session run, then pull and run the stream stages. Record the voices matched by voiceprint, the voices sent to the agent, and the voiceprints stored.
- [ ] **Step 5: Record the numbers** under "Run 2026-12-06" at the bottom of this plan:
  - voices matched by voiceprint, and voices sent to the agent;
  - voiceprints stored;
  - aliases added;
  - duplicates merged, with the spans and edges moved;
  - speaker links retracted.

  Then add the follow-ups. Check by eye that `/api/claims` shows Parmy Olson on the claim that said Parmi Olson.
- [ ] **Step 6: Commit** with `docs(plan): phase 4 run numbers`.

## Run 2026-12-06

Run against the dev database `fiber`, with no other pipeline loop running: `node src/cli.ts migrate` (applied `022_identity.sql`), five `alias add` commands, then `node src/cli.ts identity`. No model calls, so no cost. The speech service was not redeployed (Decision 6), so no session has embeddings yet.

| What | Result |
|---|---|
| Speaker links backfilled | 21 links got `method 'transcript'` and confidence 0.7 from the migration |
| Aliases added | 5: Parmi Olson → Parmy Olson, Dani Berg → Dani Burger, Subrat Patniak → Subrat Patnaik, Winnie Sue → Winnie Hsu, Emily Nicole → Emily Nicolle (spellings confirmed by a person) |
| Duplicates merged | 5 misspelled speaker entities. Moved 16 spans, 5 speaker links and 7 edges (`voices` and `about`), with revisions 1–5 |
| Voices matched by voiceprint | 0: no session has embeddings |
| Voices sent to the agent with candidates | 0 |
| Voiceprints stored | 0 |
| Speaker links retracted | 0: none was found wrong |

`/api/claims` shows Parmy Olson, Subrat Patnaik and Emily Nicolle on the claims they voice, and the misspelled names no longer appear. `/monitor` shows the identity node live: "0 voiceprints · 5 aliases".

Tests: `pnpm test` passed 160 of 160, including regression tests for the review fixes below. The speech suite passed 24 of 24.

**Branch review.** A fresh review of the whole branch found 7 issues, and all are fixed:

- A diarizer split (two labels of one session linked to one person) made `storeVoiceprints` throw and stopped every stream pass. Now it keeps one print per person and session.
- A retracted speaker's name still reached the arguments agent. `pendingWindows` now skips retracted rows, and the retraction clears `entity_id`.
- Voiceprints stored under an alias survived `retractSpeaker` and `retractAlias`. Both now delete them.
- Voiceprint candidates accepted any substring as evidence and were offered for voices that were already linked. Now the evidence must be at least 3 words of one transcript line, and linked voices get no candidates.
- `matchVoices` could overwrite a name that the transcript gave but that had no entity ("Dana"). It now skips such names.
- The legacy `speakers --name` path ignored person locks. It now respects them and records `method` and `confidence`.
- `pullVoices` touched `updated_at` on every pull. It now touches it only on a change.

### Follow-ups

- **Voiceprints have not met real audio yet.** Deploy `speech/` to the GPU host and let one live session run. Then read the similarities in `session_voices.candidates` and in the `voiceprint` evidence, and set `MATCH`, `MARGIN`, `WEAK` and `MIN_N` from them.
- **Five speaker names are still unverified:** Ali El-Khafarani, Catherine Ogundia, Yuri Ritsinkov, James Thierry and Olivia Levier. Alias them once someone knows the right spellings.
- **`stream_speakers.name` keeps the transcript spelling** after an alias ("Parmi Olson"), so the speaker agent's "names already given" list shows the misspelling. The person link is right. Show the canonical name in that list if the agent starts to repeat the misspelling.
- **`web/lib/queries.ts` (lines 60 and 374) still shows a retracted voice's old name** on speaker turns, because the web join does not filter `retracted_at`. That file was out of scope for this phase. Add `and ss.retracted_at is null` there.
- **`claims.reextract` is set but nothing reads it yet.** The cleaning agent (phase 6), or a re-extraction pass, should pick these claims up.
- **`retractSpeaker` moves `voices` only on live claims.** A claim merged into another keeps the old voice on the survivor's copied edge.
- **`addAlias` does not move `span_mentions` or `voiceprints`.** Their readers (`loadAliases`, `matchVoices`) already go through `entity_canonical`. Old windows keep their old mention rows, which affects nothing after the window has been argued.
