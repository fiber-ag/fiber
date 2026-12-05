# Phase 7: Working memory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Review verdicts that fail a criterion, and human corrections, become scoped lessons in `memories`. Before the arguments agent runs, its message gets a context block built from the graph around the input (known speakers of the source, aliases of the candidates, earlier claims about them, matching active lessons), and each call records which lessons and graph rows went in. An eval run with context on, compared with the same prompt and judge with context off, decides whether context is on by default.

**Architecture:** One new module, `src/pipeline/memory.ts`, owns lessons (store, status, mining from review calls) and context assembly. The context rides on `EpisodeInput.context`. `argumentsMessage` renders it, so the message stored in `llm_calls.input` is the full, reproducible input. A new `llm_calls.context` jsonb column holds the ids that went in, written through an optional `Agent.trace`. The prompt is not bumped: the block's header says what it is. Lessons never change a prompt. Promotion is a person running `fiber lessons promote ID --to "arguments v5"` after writing the new version by hand.

**Tech Stack:** Node 26 native TypeScript, `node:test`, Postgres 16 via `pg`, Next.js 16 (`web/`), models through `src/llm.ts`.

**Spec:** `docs/superpowers/specs/2026-12-05-agent-pipeline-design.md` ("Memory → Working memory", "Quality and evaluation", the review row of the pipeline table, build step 7). Phase 5 plan: `docs/superpowers/plans/2026-12-05-phase-5-review.md`.

## Global Constraints

- Postgres 16 with `pg_trgm` only. No new npm dependencies. Models only through `src/llm.ts`.
- Code computes every number. Lessons and context are text and ids; no model writes a count.
- A prompt file is never edited once calls exist for its version. Defaults stay arguments `v4`, `stream-v3`, review `v2`. No prompt version is added in this plan.
- A lesson never changes a prompt by itself. Promotion is by hand.
- Drop, never repair: merge checks are unchanged; context does not loosen them.
- Migration number is `023`. Phase 4 owns `022`. The runner applies any missing file in name order, so 023 before 022 on a database is fine.
- Never read or print `.env`. Real runs use `node src/cli.ts …` (`DATABASE_URL` defaults to `postgres://localhost:5432/fiber`).
- Tests run one file at a time (`node --test test/<file>.test.ts`) against `TEST_DATABASE_URL`, in a per-test schema via `withSchema` from `test/schema.ts`. Another thread shares the test database.
- Shared dev database: never start a `fiber pipeline` loop. Real runs here are `review`, `lessons`, `review-eval` and `pipeline --once` at most.
- In `web/`, touch only `web/lib/monitor.ts` and the `lessons` node and its edge in `web/components/PipelineFlow.tsx`. Phase 4 owns `identity`.
- Work on branch `feat/phase-7-memory`. Commit; do not push or merge.

## Decisions (builder's calls, for your approval)

1. **Lessons are mined from production reviews only, never from the eval set.** A review of an eval-set episode does not become a lesson. Otherwise the gate would grade the agent on notes about its own eval answers.
2. **The scope comes from the failed criterion.** `grounded` or `faithful` fails are about one article's text, so they get scope `episode:<id>`. `target`, `prediction`, `entities` or `no_outlet` fails are habits about a subject, so they get scope `entity:<about[0]>`. A person can add `global` and `source` lessons, or re-scope a lesson by retiring it and adding a new one. The lesson body is `On "<statement>": <review note>`. The model does not generalize lessons in this phase.
3. **Context is off by default (`MEMORY_CONTEXT = false`) until the gate passes.** The gate is `review-eval arguments --prompt v4 --judge v2 --context` against the stored no-context run (pass 0.645, target 0.903 on set `1f17b32f07aa`). It holds when `pass` is at least the baseline, no criterion drops by more than 0.05, and `errors` does not rise. If it holds, a separate commit flips the default. If it does not, context stays off and the report says why.
4. **No look-ahead in context.** "Earlier claims" are live claims about a candidate with `first_said_at` in the 30 days before the episode's `published_at`, not evidenced by the episode itself. Known speakers are counted the same way. This keeps a production re-run honest. It also stops the frozen eval examples from seeing the claims v4 already filed from them.
5. **`agent_state` is not built.** Every stage already resumes from its `llm_calls` rows: `pendingWindows` and `pendingEpisodes` derive the cursor from what succeeded. A stored cursor would duplicate that state and could drift from it. No agent produces open questions or notes to keep. Build it when an agent carries state that the rows cannot give back, such as a running summary of a stream across windows.
6. **Monitor edge.** The `lessons` node's one planned edge, `lessons → publish`, becomes live as `lessons → arguments`, since lessons feed the arguments agent. Label: `<n> active`.

## Review Focus

1. **Context leaks the answer.** An eval example, or a re-run of an episode, sees claims filed from that same episode, or claims from after it was published. Expected: neither appears. Test in Task 3.
2. **The cached eval call is reused across context states.** A `--context` run returns the no-context call, or a run after lessons changed returns the stale context call. Expected: the eval subject is keyed by a hash of the context block. Test in Task 4.
3. **Mining runs twice, or mines eval reviews.** Expected: one lesson per (review call, claim key). Eval-subject reviews and eval-set episodes never mine. Test in Task 2.
4. **Too many lessons for a popular entity** (bitcoin) flood the message. Expected: capped at `MAX_LESSONS = 12`, ordered episode, then entity, then source, then global, newest first. Retired and promoted lessons never appear. Test in Task 3.
5. **A status change on a lesson that is not active**, such as promoting a retired lesson, or an id that does not exist. Expected: nothing changes, and the CLI says so. Test in Task 1.

---

## File structure

| File | Responsibility |
|---|---|
| `db/migrations/023_memories.sql` | `memories` table; `llm_calls.context`; `eval_runs.lessons` |
| `src/pipeline/memory.ts` | Lessons (add, list, status, mine) and context assembly and rendering |
| `src/agent.ts` | Optional `Agent.trace` written to `llm_calls.context` |
| `src/pipeline/arguments.ts` | `EpisodeInput.context?`; `argumentsMessage` renders the block |
| `src/pipeline/run.ts` | `argumentsAgent` sets `trace`; `pipelineOnce({ context })` assembles before each call |
| `src/pipeline/review.ts` | `reviewOnce` mines lessons after reviewing |
| `src/pipeline/evals.ts` | `evalArguments({ context })`, keyed subjects, `eval_runs.lessons` |
| `src/cli.ts` | `lessons list|add|retire|promote|mine`; `pipeline --context`; `review-eval --context` |
| `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx` | Lesson counts; the `lessons` node goes live |
| `test/memory.test.ts`, `test/evals.test.ts` | Tests |

---

### Task 1: `memories` table and lessons by hand

**Files:**
- Create: `db/migrations/023_memories.sql`, `src/pipeline/memory.ts`, `test/memory.test.ts`
- Modify: `src/cli.ts`

**Interfaces:**
- Migration:
  ```sql
  create table memories (
    id             bigserial primary key,
    agent_id       text not null,                      -- the llm_calls.step it is for: 'arguments'
    scope_kind     text not null check (scope_kind in ('global', 'source', 'entity', 'episode')),
    scope_id       text,
    body           text not null,
    example        jsonb,                               -- what it came from: call_id, key, statement, failed, note, episode_id, source_id
    origin         text not null check (origin in ('review', 'human')),
    origin_call_id bigint references llm_calls,         -- the review call, for origin 'review'
    status         text not null default 'active' check (status in ('active', 'retired', 'promoted')),
    reason         text,                                -- why retired, or what it was promoted into
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    check ((scope_kind = 'global') = (scope_id is null))
  );
  create unique index memories_mined on memories (origin_call_id, (example->>'key')) where origin = 'review';
  create index memories_active on memories (agent_id, scope_kind, scope_id) where status = 'active';
  alter table llm_calls add column context jsonb;
  alter table eval_runs add column lessons bigint[];
  ```
- Produces (in `src/pipeline/memory.ts`):
  - `type ScopeKind = 'global' | 'source' | 'entity' | 'episode'`; `type Scope = { kind: ScopeKind; id: string | null }`
  - `parseScope(s: string): Scope`. `'global'` gives `{ kind: 'global', id: null }`. `'entity:cg:bitcoin'` splits on the first colon. An unknown kind, or a missing id for a non-global kind, throws `Error('scope must be global, source:ID, entity:ID or episode:ID')`.
  - `type Lesson = { id: string; agent_id: string; scope_kind: ScopeKind; scope_id: string | null; body: string; example: object | null; origin: 'review' | 'human'; status: 'active' | 'retired' | 'promoted'; reason: string | null; created_at: Date }`
  - `addLesson(db: Db, l: { agent: string; scope: Scope; body: string; example?: object | null; origin?: 'review' | 'human'; originCallId?: string | null }): Promise<string>`. `origin` defaults to `'human'`. Returns the id.
  - `listLessons(db: Db, f?: { agent?: string; status?: Lesson['status'] }): Promise<Lesson[]>`, newest first.
  - `setLessonStatus(db: Db, id: string, status: 'retired' | 'promoted', reason: string): Promise<boolean>`. Changes only an `active` lesson and sets `reason` and `updated_at`. Returns false when the lesson does not exist or is not active. An empty `reason` throws.
- CLI:
  - `fiber lessons list [--agent A] [--status S]` prints `id status agent scope body` per row, with `reason` when present.
  - `fiber lessons add --agent arguments --scope SCOPE --body TEXT` prints the id.
  - `fiber lessons retire ID --reason TEXT`.
  - `fiber lessons promote ID --to TEXT` stores `--to` as the reason, for example "arguments v5" or "merge rule: no outlet".
  - A false return from either status command prints `lesson ID is not active` and exits non-zero.

- [ ] **Step 1: Write the failing tests** in `test/memory.test.ts` (`withSchema('memory', …)`):

```ts
test('parseScope reads the four kinds and rejects the rest', () => {
  assert.deepEqual(parseScope('global'), { kind: 'global', id: null });
  assert.deepEqual(parseScope('entity:cg:bitcoin'), { kind: 'entity', id: 'cg:bitcoin' });
  assert.throws(() => parseScope('entity'), /scope must be/);
  assert.throws(() => parseScope('topic:x'), /scope must be/);
});

test('a lesson moves from active to retired or promoted once, with a reason', async () => {
  const a = await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'Dormant coins moving are flows.' });
  const b = await addLesson(db, { agent: 'arguments', scope: parseScope('source:theblock'), body: 'x' });
  assert.equal(await setLessonStatus(db, a, 'promoted', 'arguments v5'), true);
  assert.equal(await setLessonStatus(db, a, 'retired', 'late'), false, 'only active lessons change');
  assert.equal(await setLessonStatus(db, '999999', 'retired', 'gone'), false);
  await assert.rejects(setLessonStatus(db, b, 'retired', ''), /reason/);
  assert.deepEqual((await listLessons(db, { status: 'promoted' })).map((l) => [l.id, l.reason, l.origin]), [[a, 'arguments v5', 'human']]);
  await assert.rejects(db.query(`insert into memories (agent_id, scope_kind, scope_id, body, origin) values ('arguments', 'global', 'x', 'b', 'human')`));
});
```

- [ ] **Step 2: Run and confirm it fails.** `node --test test/memory.test.ts`. Expected: the module is not found.
- [ ] **Step 3: Implement** the migration, the four functions and the `lessons` CLI subcommands. Add them to the usage line.
- [ ] **Step 4: Run and confirm it passes.** `node --test test/memory.test.ts`
- [ ] **Step 5: Commit** `feat(memory): memories table and lessons by hand`

---

### Task 2: Lessons from production reviews

**Files:**
- Modify: `src/pipeline/memory.ts`, `src/pipeline/review.ts`, `src/cli.ts`, `test/memory.test.ts`

**Interfaces:**
- Consumes: `parseReview`, `CRITERIA`, `Verdict` from `review.ts`; `parseArguments` from `arguments.ts`; `readSet` and `ArgumentsExample` from `evals.ts`.
- Produces: `mineLessons(db: Db, opts?: { dir?: URL }): Promise<{ created: number; skipped: number }>`.
  - It reads every successful `review` call with `subject_kind = 'call'` (production) and joins it to the reviewed call by `subject_id`.
  - Each verdict with any criterion `false` becomes one lesson. It is inserted with `on conflict do nothing` on `memories_mined`, so a second run creates none. The lesson's fields:
    - `agent_id`: the reviewed call's `step`.
    - `origin`: `'review'`. `origin_call_id`: the review call's id.
    - `scope`: by Decision 2, using the draft claim's `about[0]`.
    - `body`: `On "<statement>": <note>`. When the note is empty, it uses `fails <criteria joined by ", ">` instead.
    - `example`: `{ call_id, key, statement, failed: Criterion[], note, episode_id, source_id }`.
  - The statement and `about` come from the reviewed call's draft, matched by `key`.
  - `skipped` counts failing verdicts on episodes in the eval set (`e<episode id>` keys of `readSet('arguments', dir)`). A missing set file means nothing is excluded.
  - `reviewOnce` calls `mineLessons(db)` after reviewing and adds `lessons: number` (created) to `ReviewSummary`.
- CLI: `fiber lessons mine` prints `<created> lessons created, <skipped> skipped (eval set)`. `fiber review` also prints the lessons it created.

- [ ] **Step 1: Write the failing test** in `test/memory.test.ts`. Fresh schema with `ARTICLE_SQL`. Run `pipelineOnce` with a fake run returning `GOOD_DRAFT`, then `reviewOnce` with a review run that fails `target` on `c2` (note `"Target should be price."`) and passes `c1`:

```ts
test('mineLessons turns failing production verdicts into scoped lessons once, and skips eval-set episodes', async () => {
  const r = await reviewOnce(db, { run: reviewRun });
  assert.equal(r.lessons, 1);
  const [l] = await listLessons(db);
  assert.deepEqual([l.agent_id, l.scope_kind, l.scope_id, l.origin, l.body],
    ['arguments', 'entity', 'cg:solana', 'review', 'On "c2": Target should be price.']);
  assert.deepEqual((l.example as any).failed, ['target']);
  assert.deepEqual(await mineLessons(db), { created: 0, skipped: 0 }, 'idempotent');
  // same data, eval set containing this episode: in a second schema, nothing is mined
  assert.deepEqual(await mineLessons(db2, { dir: setWithEpisode(episodeId) }), { created: 0, skipped: 1 });
});

test('a grounded fail is scoped to its episode', async () => {
  // review run fails grounded on c1 → scope episode:<id>
});
```

Eval reviews (`subject_kind = 'eval'`) present in the schema produce no lessons. Assert this by running `evalArguments` before `mineLessons` in the first test, or by inserting an eval review row directly.

- [ ] **Step 2: Run and confirm it fails.**
- [ ] **Step 3: Implement** `mineLessons`, the `reviewOnce` hook and the CLI.
- [ ] **Step 4: Run** `node --test test/memory.test.ts`, then `node --test test/review.test.ts`. Both pass.
- [ ] **Step 5: Commit** `feat(memory): mine lessons from failing production review verdicts`

---

### Task 3: Context assembly, rendered and traced

**Files:**
- Modify: `src/pipeline/memory.ts`, `src/agent.ts`, `src/pipeline/arguments.ts`, `src/pipeline/run.ts`, `src/cli.ts`, `test/memory.test.ts`

**Interfaces:**
- `src/agent.ts`: `Agent` gains `trace?: (input: In) => object | null`. `insertCall` writes `agent.trace?.(input) ?? null` to `llm_calls.context` on every row, failed or not.
- `src/pipeline/memory.ts`:
  - `MEMORY_CONTEXT = false` (default for `pipelineOnce`; Task 6 may flip it).
  - Caps: `MAX_SPEAKERS = 8`, `MAX_ALIASES = 5` per entity, `CLAIMS_PER_ENTITY = 3`, `MAX_CLAIMS = 12`, `MAX_LESSONS = 12`, `CLAIM_DAYS = 30`.
  - `type Context = { speakers: { id: string; name: string; claims: number }[]; aliases: { id: string; aliases: string[] }[]; claims: { id: string; statement: string; target: string | null; said: Date; about: string }[]; lessons: { id: string; scope: string; body: string }[] }`
  - `assembleContext(db: Db, input: EpisodeInput, agent?: string): Promise<Context>`. `agent` defaults to `'arguments'`. Its parts:
    - **speakers**: people or orgs with a live `voices` edge to a claim that has an `evidenced_by` span in another episode of the same `source_id`, where the claim's `first_said_at` is before `published_at`. Ordered by claim count, then id.
    - **aliases**: `entity_aliases.alias` for each candidate, excluding the alias that equals its name, ordered by alias.
    - **claims**: live claims with an `about` edge to a candidate. Each has `first_said_at` in `[published_at - CLAIM_DAYS, published_at)` and no `evidenced_by` span in this episode. They are the newest `CLAIMS_PER_ENTITY` per candidate, at most `MAX_CLAIMS` in total, with no claim twice.
    - **lessons**: active lessons for `agent` whose scope is global, `source:<source_id>`, `entity:<a candidate>` or `episode:<episode.id>`. Ordered episode, entity, source, global, then newest first, at most `MAX_LESSONS`. `scope` is printed as `kind` or `kind:id`.
  - `contextBlock(ctx: Context): string` returns `''` when all four lists are empty. Otherwise it returns:
    ```
    Context from earlier work. It is not evidence: never cite it, quote it, or file a claim from it. Use it to name speakers, entities and targets the way earlier claims did, and to avoid the listed mistakes.
    Known speakers of this source:
    - p:powell | Powell (4 claims)
    Other names for the candidates:
    - cg:solana: SOL, Solana network
    Earlier claims about the candidates:
    - [2026-11-28] cg:solana · price · Analyst says SOL will reach $300 by March 2027
    Lessons from review (mistakes made before on similar input):
    - (entity:cg:solana) On "…": Target should be price.
    ```
    A section is left out when its list is empty.
  - `contextTrace(ctx: Context): { lessons: string[]; claims: string[]; speakers: string[] }`
- `src/pipeline/arguments.ts`: `EpisodeInput` gains `context?: Context`. `argumentsMessage` appends `''` and then `contextBlock(input.context)` when the block is non-empty. The message is byte-identical to today's when there is no context.
- `src/pipeline/run.ts`:
  - `argumentsAgent` sets `trace: (i) => (i.context ? contextTrace(i.context) : null)`.
  - `pipelineOnce` takes `context?: boolean`, defaulting to `MEMORY_CONTEXT`. When it is true, each article episode and stream window gets `input.context = await assembleContext(db, input)` before `argue`.
  - The review agent never renders context: `reviewMessage` is unchanged.
- CLI: `fiber pipeline … --context` turns context on for that run.

- [ ] **Step 1: Write the failing tests** in `test/memory.test.ts`. Seed `ARTICLE_SQL`, then use `pipelineOnce` with `GOOD_DRAFT` to file c1 and c2 from episode A (item `a1`, 2026-12-01T10:00Z). Add a second item `a2` from `s-rss` at 2026-12-03T10:00Z, whose body mentions Powell and SOL, and build its episode B. Seed lessons:
  - `entity:cg:solana`
  - `episode:<A>`
  - `global`
  - one retired lesson
  - 13 active `entity:t:rates` lessons (cap)

```ts
test('context for a later episode lists earlier claims, speakers, aliases and capped scoped lessons', async () => {
  const ctx = await assembleContext(db, await loadEpisodeInput(db, B));
  assert.deepEqual(ctx.claims.map((c) => c.statement).sort(), ['c1', 'c2']);
  assert.deepEqual(ctx.speakers.map((s) => [s.id, s.claims]), [['p:powell', 1]]);
  assert.deepEqual(ctx.aliases.find((a) => a.id === 'cg:solana')!.aliases, ['SOL']);
  assert.equal(ctx.lessons.length, 12);
  assert.ok(!ctx.lessons.some((l) => l.scope === `episode:${A}`), 'another episode\'s lesson stays out');
  assert.ok(!ctx.lessons.some((l) => l.body === 'retired one'));
  assert.equal(ctx.lessons.at(-1)!.scope, 'entity:t:rates', 'entity lessons fill the cap before global');
});

test('context never shows an episode its own claims or later ones', async () => {
  const ctx = await assembleContext(db, await loadEpisodeInput(db, A));
  assert.deepEqual(ctx.claims, []);
  assert.deepEqual(ctx.speakers, []);
  assert.ok(ctx.lessons.some((l) => l.scope === `episode:${A}`));
});

test('a call with context renders the block and records what went in; without context the message is unchanged', async () => {
  const input = await loadEpisodeInput(db, B);
  assert.equal(argumentsMessage({ ...input, context: { speakers: [], aliases: [], claims: [], lessons: [] } }), argumentsMessage(input));
  await pipelineOnce(db, { run, version: 'v9-test', prompt: { version: 'v9-test', body: 't' }, streams: false, context: true });
  const row = (await db.query(`select input, context from llm_calls where step = 'arguments' and subject_id = $1 and prompt_version = 'v9-test'`, [B])).rows[0];
  assert.match(row.input, /Context from earlier work\. It is not evidence/);
  assert.deepEqual(row.context.claims.length, 2);
  assert.equal(row.context.lessons.length, 12);
});
```

- [ ] **Step 2: Run and confirm it fails.**
- [ ] **Step 3: Implement** everything above.
- [ ] **Step 4: Run** `node --test test/memory.test.ts`, then `node --test test/pipeline.test.ts`, then `node --test test/agent.test.ts`. All pass.
- [ ] **Step 5: Commit** `feat(memory): graph context and lessons in the arguments message, traced per call`

---

### Task 4: Eval with context

**Files:**
- Modify: `src/pipeline/evals.ts`, `src/cli.ts`, `test/evals.test.ts`

**Interfaces:**
- `EvalOpts` gains `context?: boolean`.
- `evalArguments` with `context: true` assembles context for each example's frozen input against the live graph (Decision 4 keeps it honest). The subject is:
  - `arguments:<key>` when `contextBlock` is empty, so the example reuses the no-context call.
  - otherwise `arguments:<key>:ctx:<first 8 hex of sha256(block)>`.

  When the lessons or the graph change, the subject changes too, and the example runs again. The review subject stays keyed by the arguments call id. `EvalResult` gains `lessons: string[] | null`: `null` with context off, else the sorted, unique lesson ids used across the run. `storeRun` writes it to `eval_runs.lessons`.
- CLI: `fiber review-eval arguments --prompt vN [--judge vN] [--context]`. The side-by-side table groups by `(prompt_version, lessons is not null)` and labels context rows `vN+ctx`.

- [ ] **Step 1: Write the failing test** in `test/evals.test.ts`. It uses the existing set fixture and seeds one `global` lesson.

```ts
test('evalArguments with context keys calls by the context it saw and records the lessons', async () => {
  const off = await evalArguments(db, { version: 'v1', run, dir });
  const on = await evalArguments(db, { version: 'v1', run, dir, context: true });
  assert.equal(on.calls, 2, 'a new arguments call and its review');
  assert.deepEqual(on.lessons, [lessonId]);
  assert.equal(off.lessons, null);
  assert.equal((await evalArguments(db, { version: 'v1', run, dir, context: true })).calls, 0, 'same context, cached');
  await addLesson(db, { agent: 'arguments', scope: parseScope('global'), body: 'another' });
  assert.equal((await evalArguments(db, { version: 'v1', run, dir, context: true })).calls, 2, 'new lesson, new subject');
  assert.deepEqual((await db.query(`select lessons from eval_runs order by id`)).rows.map((r) => r.lessons?.length ?? null), [null, 1, 1, 2]);
});
```

- [ ] **Step 2: Run and confirm it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test test/evals.test.ts`. It passes.
- [ ] **Step 5: Commit** `feat(eval): score arguments with working-memory context`

---

### Task 5: Lessons on `/monitor`

**Files:**
- Modify: `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx`

**Interfaces:**
- `COUNTS` gains:
  - `lessons_active`, `lessons_retired`, `lessons_promoted`;
  - `context_calls`: production calls with `context is not null`, and `subject_kind` distinct from `'eval'`;
  - `last_lesson_at`: the latest of `memories.created_at` and `updated_at`.
- `PipelineFlow.tsx` changes only the `lessons` node and its one edge:
  - node: `tone: "live"`; `status`: `<active> active`; `detail`: `<retired> retired · <promoted> promoted · <context_calls> calls with context`; `lastAt`: `last_lesson_at`.
  - edge: `plan("lessons", "publish", "t", "bl")` becomes `live("lessons", "arguments", "t", "b", "<active> active")`.

- [ ] **Step 1: Implement both files.**
- [ ] **Step 2: Typecheck:** `pnpm --dir web exec tsc --noEmit` reports no errors. Then `pnpm --dir web test` passes.
- [ ] **Step 3: Render** `/monitor` against the dev database after Task 6's mining (`pnpm --dir web dev` in this worktree). Confirm the lessons node is green, shows its counts, and has a live edge into Arguments. Take a screenshot for the report.
- [ ] **Step 4: Commit** `feat(monitor): working memory node live with lesson counts`

---

### Task 6: Real lessons and the gate

Run on the dev database with the real model (`node src/cli.ts`, never a `pipeline` loop):

- [ ] **Step 1:** `node src/cli.ts migrate` applies `023_memories.sql`.
- [ ] **Step 2:** `node src/cli.ts review --limit 60`. Review v2 runs over the production arguments calls not yet reviewed at v2, which is about 60 episode calls. Lessons are mined as it goes. Then run `node src/cli.ts lessons mine` (it should create nothing new) and `node src/cli.ts lessons list`. Read every mined lesson and retire any whose note is wrong or does not apply beyond its claim, giving the reason.
- [ ] **Step 3:** `node src/cli.ts review-eval arguments --prompt v4 --judge v2`. This is the cached baseline: 0 new calls.
- [ ] **Step 4:** `node src/cli.ts review-eval arguments --prompt v4 --judge v2 --context`.
- [ ] **Step 5:** Apply Decision 3's gate. If it holds, set `MEMORY_CONTEXT = true` and commit `feat(memory): working-memory context on by default (eval: …)` with both score rows in the body. If it does not hold, leave the default off. Commit the plan's report notes either way.
- [ ] **Step 6:** Report the branch, the test results (each file run alone), the lesson counts by scope and criterion, a sample of three lessons, and the eval rows with and without context.

---

## Not in this plan

- **Model-written or generalized lessons.** A `lessons` agent that folds many notes into one global rule. Add it when hand-curating mined lessons gets slow.
- **Review-driven promotion.** The spec defers it to "After".
- **Context for the noise, speaker and resolve agents.** `assembleContext` takes an `agent` argument, so each can opt in when its eval set exists.
- **`agent_state`.** See Decision 5.
- **Revisions for lesson status changes.** `reason` and `updated_at` record the last change. Phase 6's `revisions` table can take over once it exists.
