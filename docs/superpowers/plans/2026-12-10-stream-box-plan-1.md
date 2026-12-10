# Stream Box (Plan 1: contract, service, box staging) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fiber can receive clean stream data over HTTPS, and a `stream/` service copied from yt-stream can produce and push it, staged on the Monash box and ready to cut over.

**Architecture:** Fiber's Next.js app gains two bearer-guarded routes (`GET /api/box/plan`, `POST /api/box/ingest`) that write the existing `stream_*` tables. `stream/` is yt-stream's speech service, backend (renamed worker) and LLM proxy, plus four worker additions: turns with a settle delay, an outbox pusher, a slot scheduler driven by Fiber's plan, and a live-edge session clock. The box only makes outbound calls.

**Tech Stack:** Fiber: Node 26, TypeScript run directly, `node --test`, Postgres, Next.js 16 route handlers. Worker: Node 24, TypeScript via tsx, Express 5, zod 4, vitest, Postgres 17. Speech: Python 3.12, pytest, faster-whisper, pyannote.

**Spec:** `docs/superpowers/specs/2026-12-10-stream-box-design.md`. Read it first; this plan covers its "Order of work" steps 1 and 2 and the box preparation for step 4. Steps 3 and 5 to 7 (Fiber pipeline changes, the box page and admin password, deletions) are Plan 2, written after this one runs.

## Global Constraints

- Work on branch `stream-box`. Never push; never commit to `main` (a push to `main` deploys production).
- Nothing under `stream/` imports from Fiber's `src/` or `web/`, and nothing there imports from `stream/`.
- Fiber's old stream code and its tests must keep passing: this plan deletes nothing in `src/`, `speech/` or `test/`, and its migration only adds.
- A pushed turn is immutable: `(session_id, seq)` is written once. Sessions and speakers are upserts of the newest state.
- `settle_s` = 180. Turn text is cut before 600 characters. Pusher interval 15 s, at most 500 turns per batch (send 200). Scheduler interval 15 s, liveness probe at most once per 60 s per source. Slots default 2 (Fiber), `MAX_SLOTS` default 3 (box ceiling).
- Box session status `degraded` (the speech link died; nothing serves the session any more) counts as ended and is pushed as `error`; so is a stopped session with an error. (Amended 2026-12-10: the first draft pushed `degraded` as `live`, which would have left a dead session live in Fiber for ever.)
- Sessions the scheduler starts use `live_edge: true` and never run claim extraction.
- `web/AGENTS.md`: read `web/node_modules/next/dist/docs/` on route handlers before writing them.
- Never print or commit secrets. `.env` files stay out of git. `../vps/monash.sh '<cmd>'` runs a command on the box; it contains a password, so never cat it.
- On the box, do not stop, restart or modify the yt-stream, yt-engine, yt-list, conf-tracker or Ollama stacks, their cron lines, or their data. The cutover is a separate, owner-confirmed step.
- Tests that need Postgres: Fiber's use `TEST_DATABASE_URL` (default `postgres://localhost:5432/fiber_test`, needs `pg_trgm`); the worker's use the compose Postgres on `TEST_PG_PORT` (default 5434). If no local Postgres can be started, run them on the box (Task 9 shows how) and say so in the task report.

## Review Focus

1. **A batch arrives twice, or half of it was already stored** (the box retried after a timeout): row counts must not change and no row may be rewritten. Pinned in Task 2.
2. **A speaker merge or rename lands after its turns were pushed:** the turn rows stay byte-identical; only the speaker row changes, and a human-set or retracted speaker row is never overwritten. Pinned in Task 2.
3. **Fiber is down for minutes, then returns:** turns are delivered in order with no gap and no duplicate, and recording never blocked. Pinned in Task 6.
4. **One session Fiber rejects (unknown source):** it is set aside and every other session keeps flowing. Pinned in Task 6.
5. **Slots are full and a higher-priority source goes live, or the slot count is lowered:** the lowest-priority session is the one stopped, and the scheduler does not restart it on the next pass. Pinned in Task 7.

---

### Task 0: Branch and baseline

**Files:** none changed.

- [ ] **Step 1:** `git checkout -b stream-box`, then commit the spec and this plan: `git add docs/superpowers && git commit -m "docs: stream box design and plan 1"`.
- [ ] **Step 2:** Find out which test databases are reachable: try `psql postgres://localhost:5432/fiber_test -c 'select 1'` and `docker ps`. Record the result in the task report; later tasks use it to decide where tests run.

### Task 1: Fiber migration (additive)

**Files:**
- Create: `db/migrations/038_box_ingest.sql` (035 in the first draft; main took 035 to 037)
- Test: `test/box-schema.test.ts`

**Interfaces:**
- Produces: columns `stream_speakers.merged_into text`, `stream_sessions.ended_at timestamptz`, `sources.stream_enabled boolean not null default true`, `sources.stream_priority int`; tables `box_status (box_id text primary key, at timestamptz not null, payload jsonb not null, received_at timestamptz not null default now())` and `box_settings (box_id text primary key, slots int not null default 2 check (slots >= 0))`; `stream_speakers.name` and `.evidence` nullable; `stream_speakers.method` also accepts `'caption'`.

- [ ] **Step 1: Write the failing test** in `test/box-schema.test.ts`, using `withSchema` from `test/schema.ts` (pattern: `test/videos-schema.test.ts`). Tests:
  - `'a speaker row can exist without a name'`: insert a stream source and session, then `insert into stream_speakers (session_id, label) values ($1, 'S1')` succeeds, and a second insert with `method = 'caption', merged_into = 'S2'` succeeds.
  - `'stream sources default to enabled with priority from tier'`: the schema is fresh, so the backfill has no rows to act on; assert the defaults instead: after `insert into sources (id, kind, url, tier) values ('a', 'stream', 'u', 1)`, `stream_enabled` is true and `stream_priority` is null. Also assert `select slots from box_settings where box_id = 'monash'` is 2.
  - `'box_settings refuses negative slots'`: `assert.rejects`.
- [ ] **Step 2:** Run `node --test test/box-schema.test.ts`; expect failures naming the missing columns.
- [ ] **Step 3: Write the migration.** Drop and re-add the `stream_speakers` method check with `'caption'` added (find the constraint's name in `db/migrations/022_identity.sql`; an inline column check is named `stream_speakers_method_check`). `alter column name drop not null`, same for `evidence`. Backfill: `update sources set stream_priority = tier where kind = 'stream'`. Insert `box_settings ('monash', 2)`.
- [ ] **Step 4:** Run the test again; expect PASS. Run `pnpm test` if the database is reachable; expect no new failures.
- [ ] **Step 5:** Commit: `feat(db): landing columns and box tables for the stream box`.

### Task 2: Fiber ingest core and routes

**Files:**
- Create: `web/lib/box.ts`, `web/app/api/box/plan/route.ts`, `web/app/api/box/ingest/route.ts`
- Modify: `.env.example` (add `BOX_INGEST_TOKEN=`)
- Test: `test/box-ingest.test.ts` (root test runner, so it can use `withSchema`; it imports `../web/lib/box.ts`)

**Interfaces:**
- Consumes: Task 1's schema.
- Produces, all in `web/lib/box.ts` (no `@/` alias imports, no module-level pool, so the root tests can import it):

```ts
export type Db = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>; connect?: () => Promise<any> };
export type Plan = { slots: number; sources: { id: string; url: string; priority: number; enabled: boolean }[] };
export type IngestBatch = {
  box_id: string;
  heartbeat?: { at: string; [k: string]: unknown };
  sessions: { id: string; source_id: string; video_id: string; status: 'starting' | 'live' | 'stopped' | 'error';
              started_at: string | null; ended_at: string | null; error: string | null; asr_model: string | null }[];
  speakers: { session_id: string; speaker_id: string; merged_into: string | null; name: string | null; role: string | null;
              name_source: 'transcript' | 'caption' | null; confidence: number | null; evidence: string | null }[];
  turns: { session_id: string; seq: number; t0: number; t1: number; speaker_id: string | null; text: string }[];
};
export function boxAuth(header: string | null, token: string | undefined): 'ok' | 'unset' | 'denied';   // constant-time compare of "Bearer <token>"
export function parseBatch(json: unknown): { ok: true; batch: IngestBatch } | { ok: false; status: 400 | 413; error: string };
export class BatchRejected extends Error {}                                  // route answers 400 with its message
export async function loadPlan(db: Db, boxId?: string): Promise<Plan>;        // boxId default 'monash'
export async function applyBatch(pool: import('pg').Pool, batch: IngestBatch): Promise<{ turns: number }>;
```

- Routes: `GET /api/box/plan` → 200 `Plan`; `POST /api/box/ingest` → 200 `{ ok: true, turns }`. Both: `boxAuth` `'unset'` → 503, `'denied'` → 401. Ingest: `parseBatch` failure → its status; `BatchRejected` → 400 `{ error }`. Both export `dynamic = "force-dynamic"` and use `pool` from `@/lib/db`.

Rules `applyBatch` implements, in one transaction:
- Session: upsert by `id` into `stream_sessions (id, source_id, video_id, status, started_at, ended_at, error, asr_model)`. A `source_id` that is not a `kind = 'stream'` source → `BatchRejected('session <id>: unknown source <source_id>')`.
- Speaker: upsert by `(session_id, label = speaker_id)`: `name, role, evidence, confidence, merged_into, method = name_source`. Skip the row entirely when the stored row has `method = 'human'` or `retracted_at is not null`. When the stored `name` differs from the new one, also set `entity_id = null` (Plan 2 re-links it).
- Turn: `insert into stream_segments (session_id, seq, t0, t1, text, speaker) ... on conflict (session_id, seq) do nothing`; the returned count is `turns`. A turn whose session is neither in the batch nor stored → `BatchRejected('turn <session_id>#<seq>: unknown session')`.
- Heartbeat: upsert `box_status` with `at` and the whole heartbeat as `payload`.
- `parseBatch`: `box_id` non-empty string; arrays default to empty; more than 500 turns → 413; a turn needs integer `seq >= 1`, finite `t0 <= t1`, non-empty `text`; ids must be uuids; a bad row → 400 naming the field.
- `loadPlan`: `slots` from `box_settings` (2 when no row); sources `kind = 'stream'`, `priority = coalesce(stream_priority, tier)`, ordered by priority then id.

- [ ] **Step 1: Write the failing tests** in `test/box-ingest.test.ts`:
  - `boxAuth`: `('Bearer t', 't')` → `'ok'`; `('Bearer x', 't')`, `('t', 't')`, `(null, 't')` → `'denied'`; `('Bearer t', undefined)` and `('Bearer ', '')` → `'unset'`.
  - `parseBatch`: 501 turns → `status 413`; `seq: 0` → 400; a minimal `{ box_id: 'monash' }` → ok with three empty arrays.
  - `'a batch lands in the stream tables'`: one session, two speakers (S1 named, S2 merged into S1), three turns → rows present with those values; result `{ turns: 3 }`.
  - `'the same batch twice changes nothing'` (Review Focus 1): second call returns `{ turns: 0 }`; `select count(*)` unchanged; and a re-sent turn with different `text` leaves the stored text as first written.
  - `'a later speaker state replaces the earlier one, turns untouched'` (Review Focus 2): push speaker S1 with no name, then with `name: 'Jay Powell', name_source: 'caption'`; row shows the name and `method = 'caption'`; `stream_segments` rows identical before and after (compare `row_to_json`).
  - `'a human-set or retracted speaker row is left alone'`: set `method = 'human'` by SQL, push a different name, name unchanged; same with `retracted_at = now()`.
  - `'a renamed speaker loses its entity link'`: store `entity_id` by SQL, push a new name → `entity_id` null; push the same name again → a link set in between stays.
  - `'an unknown source rejects the whole batch'`: `assert.rejects(..., BatchRejected)` and no row of the batch is stored, including its valid sessions.
  - `'a turn for an unknown session rejects the batch'`.
  - `'loadPlan orders by priority and reports the switch'`: two stream sources (one `stream_enabled = false`), one rss source → two entries, rss absent; `slots` 2 with no settings row, 1 after `insert into box_settings values ('monash', 1)`.
  - `'the heartbeat replaces the box status'`: two batches → one `box_status` row carrying the second `at`.
- [ ] **Step 2:** Run `node --test test/box-ingest.test.ts`; expect failures on the missing module.
- [ ] **Step 3:** Implement `web/lib/box.ts`. `applyBatch` takes a client from the pool, `begin`/`commit`, `rollback` on any throw.
- [ ] **Step 4:** Implement the two route handlers (thin: auth, parse, call, map errors).
- [ ] **Step 5:** Run the test file; expect PASS. Run `pnpm --dir web exec tsc --noEmit`; expect no errors. If a dev database is reachable, start `pnpm web`, and check with curl: no header → 401 (or 503 with the env var unset); with the token → `GET /api/box/plan` returns JSON.
- [ ] **Step 6:** Commit: `feat(web): box plan and ingest routes`.

### Task 3: Copy yt-stream into `stream/`

**Files:**
- Create: `stream/speech/`, `stream/worker/` (from `backend/`), `stream/proxy/`, `stream/deploy/`, `stream/docs/how-it-works.md`, `stream/README.md`, `stream/.gitignore`
- Modify: `.github/workflows/deploy.yml` (add `"stream/**"` to `paths-ignore`), root `.gitignore` if needed

- [ ] **Step 1:** Copy from the working tree of `/root/ai/fiber/yt-stream` (not `git archive`: `docs/how-it-works.md` and the ngrok fix in `deploy/run-ngrok.sh` are uncommitted there) with `rsync -a`, excluding `.git`, `node_modules`, `.venv`, `.next`, `__pycache__`, `.pytest_cache`, `*.egg-info`, `data`, `.env`, `.env.local`, `.env.prod`, `*.tsbuildinfo`, `*.log`. Do not copy `frontend/`, `.superpowers/`, `.claude/`, `docs/` other than `how-it-works.md`.
- [ ] **Step 2:** Verify no secret came along: `git status --short stream | grep -i env` shows only `.env.example` files; `grep -rIl "sk-ant\|ngrok_authtoken\|authtoken:" stream` prints nothing.
- [ ] **Step 3:** In `stream/worker/package.json` set `"name": "fiber-stream-worker"`. Do not rename anything else yet.
- [ ] **Step 4:** Write `stream/README.md`: what the service is (three sentences from the spec's Intent), the package table (speech 8100, worker 8092, proxy 4002), "run every command from inside a package", and a pointer to the spec. Write `stream/.gitignore` covering the exclusions of Step 1.
- [ ] **Step 5:** Baseline tests, where a database is reachable (else defer to Task 9 and say so): `cd stream/worker && pnpm install --frozen-lockfile && pnpm type-check && pnpm test`; expect the same result as in `yt-stream/backend`. `cd stream/proxy` and `stream/speech`: run `pytest -q` if their environments exist locally; speech's GPU tests are skipped without `SPEECH_GPU_AUDIO`.
- [ ] **Step 6:** Commit: `feat(stream): copy yt-stream's speech, worker, proxy and deploy`.

### Task 4: Speech: live edge, probe, GPU in health

**Files:**
- Modify: `stream/speech/src/speech/events.py` (`SessionConfig`), `stream/speech/src/speech/source.py`, `stream/speech/src/speech/session.py`, `stream/speech/src/speech/server.py`
- Test: `stream/speech/tests/test_source.py`, `test_session.py`, `test_server.py`

**Interfaces:**
- Produces:
  - `SessionConfig.live_edge: bool = False`. When true and the URL is a live stream, the source reads only from the live edge (the existing `spawn_edge` path that `YoutubeSource` already uses for a stream with no rewind), stream time starts at 0 with the first sample read, and `SessionStarted.started_at` is the wall-clock time that first sample was read. For a recording the flag changes nothing.
  - `GET /probe?url=<youtube url>` → `{"live": bool, "video_id": str | null, "title": str | null}`. Uses the existing `probe_youtube`. A URL that is not live, does not resolve, or errors → `{"live": false, "video_id": null, "title": null}` with status 200. No auth (the service is bound to the docker bridge).
  - `GET /healthz` adds `"gpu": {"used_mb": int, "total_mb": int} | null` (`torch.cuda.mem_get_info`; null when CUDA is unavailable or it raises).

- [ ] **Step 1:** Read `source.py` `YoutubeSource` and `session.py` in full; note in the task report how the no-rewind edge path sets `first_t` and `broadcast_start`.
- [ ] **Step 2: Write the failing tests** with the fakes the test files already use (`probe`, `spawn`, `spawn_edge`, `now`):
  - `test_live_edge_never_reads_from_the_start`: `live_edge=True`, live probe → `spawn` (from-start) call count 0, `spawn_edge` called once, first frame at `t == 0`.
  - `test_live_edge_started_at_is_first_sample_wall_time`: fake `now` returns 1_800_000_000.0 when the first frame is read → `SessionStarted.started_at` is that instant in ISO form.
  - `test_live_edge_ignored_for_a_recording`: recording probe → `spawn` used as before.
  - `test_live_edge_reconnects_at_the_edge`: the edge process ends once → `spawn_edge` called again, no from-start read, clock continues from frames delivered.
  - `test_probe_reports_live`, `test_probe_not_live_is_200_false` (probe raising → false).
  - `test_healthz_reports_gpu_or_null`.
- [ ] **Step 3:** Run `pytest -q tests/test_source.py tests/test_session.py tests/test_server.py`; expect the new tests to fail.
- [ ] **Step 4:** Implement. Keep the default path byte-for-byte as it is.
- [ ] **Step 5:** Run the full `pytest -q`; expect PASS with no previously passing test broken.
- [ ] **Step 6:** Commit: `feat(stream/speech): live-edge sessions, a liveness probe, GPU in health`.

### Task 5: Worker: turns, settle, outbox

**Files:**
- Create: `stream/worker/db/migrations/007_box.sql`, `stream/worker/src/pipeline/turns.ts`, `stream/worker/src/repositories/outbox.ts`, `stream/worker/src/ingest/settler.ts`
- Modify: `stream/worker/src/contracts.ts` (add `SettleConfig`; let `SessionConfig` carry `live_edge`), `stream/worker/src/repositories/sessions.ts` (`source_id`, `priority` on create and in `Session`)
- Test: `stream/worker/test/turns.test.ts`, `outbox.test.ts`, `settler.test.ts`

**Interfaces:**
- Consumes: `segmentsToLines` and `Line` (`src/pipeline/lines.ts`), `segments.list`, `speakers.list`, `createLoop`/`LoopFactory` (`src/ingest/loop.ts`).
- Produces:

```ts
// contracts.ts
export const SettleConfig = z.object({ settle_s: z.number().nonnegative().default(180), settle_interval_s: z.number().min(1).default(15) });
// pipeline/turns.ts
export interface Turn { t0: number; t1: number; speaker_id: string | null; text: string }
export const MAX_TURN_CHARS = 600;
/** Lines joined while the speaker stays the same, cut at a line boundary before maxChars. resolve maps a merged speaker to its survivor. */
export function buildTurns(lines: Line[], resolve: (id: string | null) => string | null, maxChars?: number): Turn[];
/** The turns that may be emitted now: those ending at or before clock - settleS; when final, all of them. The last turn is held back unless final. */
export function settledTurns(turns: Turn[], opts: { clock: number; settleS: number; final: boolean }): Turn[];
// repositories/outbox.ts
export async function cursor(db: Queryable, sessionId: string): Promise<{ seq: number; t1: number }>;       // {0, 0} when empty
export async function append(db: Queryable, sessionId: string, turns: Turn[]): Promise<number>;            // assigns seq = cursor.seq + 1.., gapless; returns count
export async function unsent(db: Queryable, sessionId: string, limit: number): Promise<(Turn & { seq: number })[]>;
export async function markSent(db: Queryable, sessionId: string, throughSeq: number): Promise<void>;
export async function setAside(db: Queryable, sessionId: string, reason: string): Promise<void>;
export async function pending(db: Queryable): Promise<{ session_id: string; depth: number }[]>;            // sessions with unsent turns or not finally pushed, not set aside
export async function markFinal(db: Queryable, sessionId: string): Promise<void>;
// ingest/settler.ts
export function settlerFactory(): LoopFactory;   // a Loop with intervalS = settle_interval_s and finalRun = true
```

- Migration `007_box.sql`: `alter table sessions add column source_id text, add column priority integer`; `create table outbox_turns (session_id uuid not null references sessions (id), seq integer not null, t0 double precision not null, t1 double precision not null, speaker_id text, text text not null, created_at timestamptz not null default now(), primary key (session_id, seq))`; `create table push_state (session_id uuid primary key references sessions (id), sent_seq integer not null default 0, final_pushed_at timestamptz, set_aside_at timestamptz, set_aside_reason text)`.
- Settler run (`upTo` is the stream clock, `Infinity` on the final run): read `cursor`; load segments with `t1 > cursor.t1`; lines = `segmentsToLines` filtered to `t0 >= cursor.t1`; `resolve` follows `speakers.merged_into` to the survivor (guard against a cycle with a hop limit of 10); `settledTurns(buildTurns(...), { clock: upTo, settleS, final: upTo === Infinity })`; `append`. It logs and swallows its own errors, as the namer does.

- [ ] **Step 1: Write the failing unit tests** (`turns.test.ts`, no database):
  - same speaker across three lines → one turn, text joined with single spaces, `t0` of the first, `t1` of the last.
  - speaker change → two turns; a `null` speaker is its own run.
  - a 700-character same-speaker run of 7 lines → two turns, the first at most 600 characters, no line split.
  - `resolve` mapping S2→S1 joins S1,S2,S1 lines into one turn labelled S1.
  - `settledTurns`: turns ending at 100, 200, 300 with `clock: 400, settleS: 180` → the first two (220 is the limit); `clock: 1000` → the first two still, because the last is held back; `final: true` → all three; empty in → empty out.
- [ ] **Step 2: Write the failing database tests** (`outbox.test.ts`, `settler.test.ts`, with `inRollback` from `test/db.ts`):
  - `append` twice gives seq 1..n then n+1.., `cursor` returns the last seq and t1.
  - `unsent` respects `sent_seq`; `markSent` never moves backwards; `setAside` removes the session from `pending`.
  - settler: store segments whose words carry speakers covering 0 to 400 s, run with `upTo = 300` and `settle_s: 180` → only turns ending by 120 are in the outbox; run again with the same `upTo` → nothing new (no duplicates); mark S2 merged into S1, run with `Infinity` → the rest appear with the survivor's id and the earlier rows are unchanged.
  - `'a turn is never emitted twice across runs'`: runs at 200, 260, 320, final → seqs are 1..n with no repeated `t0`.
- [ ] **Step 3:** Run `pnpm test`; expect the new files to fail.
- [ ] **Step 4:** Implement the migration, `turns.ts`, `outbox.ts`, `settler.ts`, the contract and repository changes.
- [ ] **Step 5:** Run `pnpm type-check && pnpm test`; expect PASS.
- [ ] **Step 6:** Commit: `feat(stream/worker): settled turns and the outbox`.

### Task 6: Worker: Fiber client and pusher

**Files:**
- Create: `stream/worker/src/push/fiber-client.ts`, `stream/worker/src/push/pusher.ts`
- Modify: `stream/worker/src/config.ts` (`FIBER_URL` optional url, `BOX_INGEST_TOKEN` optional, `BOX_ID` default `"monash"`, `MAX_SLOTS` int default 3), `stream/worker/.env.example`, `stream/worker/vitest.config.ts` (test env)
- Test: `stream/worker/test/fiber-client.test.ts`, `pusher.test.ts`

**Interfaces:**
- Consumes: Task 5's outbox functions; the batch and plan shapes of Task 2 (copy the two types into `fiber-client.ts`; the JSON is the contract, there is no shared code).
- Produces:

```ts
export interface FiberClient {
  plan(): Promise<Plan>;                                             // throws on any failure
  ingest(batch: IngestBatch): Promise<{ ok: true; turns: number } | { ok: false; status: number; error: string }>;  // status 0 = network failure
}
export function fiberClient(opts: { url: string; token: string; fetch?: typeof fetch; timeoutMs?: number }): FiberClient;   // timeout default 20 s
export interface Heartbeat { at: string; slots_used: number; max_slots: number; outbox_depth: number; gpu_mem_used_mb: number | null;
  gpu_mem_total_mb: number | null; version: string; running: { session_id: string; source_id: string | null; lag_s: number | null; speakers: number }[]; waiting: string[] }
export interface Pusher { pushOnce(): Promise<{ sent: number; failed: boolean }>; start(intervalMs?: number): void; stop(): void; lastOkAt(): Date | null }
export function createPusher(deps: { db: Queryable; fiber: FiberClient; boxId: string; heartbeat: () => Promise<Heartbeat>; batchSize?: number }): Pusher;   // batchSize default 200
```

- `pushOnce`: for each session in `outbox.pending` that has a `source_id` (a session without one is never pushed): build one batch with that session's current row (status mapped: `degraded` → `live`; `stopped` with `error` → `error`; `ended_at` = `stopped_at`; `video_id` from the session; `asr_model` from `models`), all its speakers (`name_source`, `name_confidence` → `confidence`, `name_quote` → `evidence`), and up to `batchSize` unsent turns; the heartbeat rides on the first batch of the pass (a pass with nothing pending still sends a heartbeat-only batch). On `ok`: `markSent`; loop the session until no unsent turns remain; when the session is ended and drained, `markFinal`. On status 400: `setAside(session, error)` and continue with the next session. On any other failure: stop the pass, `failed: true`; the next pass starts from the same point. `start` runs passes back to back never overlapping, waiting `intervalMs` (15 000) between them, doubling up to 120 000 after consecutive failures and resetting on success.

- [ ] **Step 1: Write the failing tests**, with a fake `FiberClient` that records batches and can be told to fail:
  - `'turns go out in order and are marked sent'`: 450 turns, batch size 200 → three ingest calls with seq 1–200, 201–400, 401–450.
  - `'Fiber down, then back'` (Review Focus 3): the fake fails with status 0 for two passes while turns keep being appended, then succeeds → the union of delivered seqs is exactly 1..n, each once, in order; `sent_seq` equals n.
  - `'a 503 or a timeout is retried, not set aside'`.
  - `'a 400 sets one session aside and the other keeps flowing'` (Review Focus 4): two sessions; the fake answers 400 for the first → `set_aside_reason` holds the message, the second session's turns are delivered in the same pass, and the first is skipped on the next pass.
  - `'a session without a source is never pushed'`.
  - `'degraded is pushed as live, an error end as error'`.
  - `'an ended, drained session is pushed one last time and then left alone'`: after `markFinal` it is absent from later passes.
  - `'a heartbeat goes out even with nothing to push'`.
  - `fiberClient`: sends `authorization: Bearer <token>` and JSON; maps a 413 and a thrown fetch to `{ ok: false }` with status 413 and 0; `plan()` parses the body and throws on non-2xx.
- [ ] **Step 2:** Run the two files; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm type-check && pnpm test`; expect PASS.
- [ ] **Step 5:** Commit: `feat(stream/worker): push settled turns to Fiber`.

### Task 7: Worker: slot scheduler

**Files:**
- Create: `stream/worker/src/schedule/decide.ts`, `stream/worker/src/schedule/scheduler.ts`, `stream/worker/src/schedule/probe.ts`
- Test: `stream/worker/test/decide.test.ts`, `scheduler.test.ts`

**Interfaces:**
- Consumes: `FiberClient.plan` (Task 6), `SessionRunner` (`start`, `stop`, `live`), `sessions.create` with `source_id`/`priority` (Task 5), speech `GET /probe` (Task 4).
- Produces:

```ts
// decide.ts (pure)
export interface PlanSource { id: string; url: string; priority: number; enabled: boolean }
export interface Running { sessionId: string; sourceId: string; priority: number }
export interface Decision { start: PlanSource[]; stop: string[]; waiting: string[] }    // stop: session ids; waiting: source ids live with no slot
export function decide(input: { slots: number; sources: PlanSource[]; live: Set<string>; running: Running[] }): Decision;
// probe.ts
export type Probe = (url: string) => Promise<{ live: boolean; video_id: string | null }>;
export function speechProbe(speechWsUrl: string, fetchImpl?: typeof fetch): Probe;   // ws://host:port/sessions -> http://host:port/probe
// scheduler.ts
export interface Scheduler { tick(): Promise<Decision | null>; start(intervalMs?: number): void; stop(): void; state(): { slots: number; waiting: string[]; planAt: Date | null } }
export function createScheduler(deps: { db: Queryable; runner: SessionRunner; fiber: FiberClient; probe: Probe; maxSlots: number; now?: () => number }): Scheduler;
```

- `decide`: effective order is priority ascending (1 is highest), then source id. The wanted set is the first `slots` sources that are enabled and live. `stop` = running sessions whose source is not in the wanted set (switched off, no longer in the plan, or outranked). `start` = wanted sources with no running session, but only as many as there are free slots after the stops (so a stop and its replacement start can happen in one pass). `waiting` = enabled, live sources outside the wanted set. A running session whose source is in the wanted set but not reported live is kept (a probe miss must not kill a session).
- `tick`: fetch the plan (on failure keep the last one; with no plan ever fetched, do nothing and return null); `slots = min(plan.slots, maxSlots)`; probe each enabled source at most once per 60 s, reusing the cached answer in between; `running` = `runner.live()` joined to their session rows (sessions with a `source_id` only; hand-started sessions without one do not count against slots and are never stopped by the scheduler); apply `decide`: `runner.stop` each, then for each start `sessions.create({ sourceUrl: 'https://www.youtube.com/watch?v=' + video_id, config: { live_edge: true, extract: false }, source_id, priority })` and `runner.start`. A start that throws is logged and retried on a later pass.

- [ ] **Step 1: Write the failing `decide` tests:**
  - two slots, three live enabled sources with priorities 1, 2, 2 (ids a, b, c), nothing running → start a and b; waiting [c].
  - `'a higher priority going live takes the lowest slot'` (Review Focus 5): running b and c (priority 2), a (priority 1) goes live → stop c's session, start a; and running the result through `decide` again → no starts, no stops, waiting [c].
  - `'lowering slots stops the lowest'`: running a, b with slots 1 → stop b's session; second pass stable.
  - `'a switched-off source is stopped and frees its slot'`: running a, b; b disabled; c live → stop b, start c.
  - `'a probe miss keeps a running session'`: running a, `live` empty → no stops.
  - `'slots 0 stops everything'`; `'a source removed from the plan is stopped'`; ties break by id.
- [ ] **Step 2: Write the failing scheduler tests** with a fake runner, fake `FiberClient` and fake probe:
  - a plan with one live source → one session created with `live_edge: true`, `extract: false`, the source id and priority, and started.
  - `plan.slots = 5`, `maxSlots = 3`, four live sources → three sessions.
  - Fiber unreachable on the second tick → the first plan is still applied; unreachable from the first tick → nothing starts.
  - the probe is called once per source across four ticks inside 60 s, again after it.
  - a session that ended (not in `runner.live()`) whose source is still live → started again on the next tick as a new session.
  - a hand-started session with no `source_id` is not stopped and takes no slot.
- [ ] **Step 3:** Run; expect failures. **Step 4:** Implement. **Step 5:** `pnpm type-check && pnpm test`; expect PASS.
- [ ] **Step 6:** Commit: `feat(stream/worker): slot scheduler driven by Fiber's plan`.

### Task 8: Worker: wiring, control API, deploy files

**Files:**
- Modify: `stream/worker/src/index.ts`, `stream/worker/src/app.ts`, `stream/worker/src/routes/sessions.routes.ts`, `stream/worker/src/contracts.ts` (`CreateSessionBody.source_id` optional string)
- Create: `stream/worker/src/routes/box.routes.ts`, `stream/worker/src/push/heartbeat.ts`
- Modify: `stream/deploy/compose.yaml`, `auto-deploy.sh`, `run-speech.sh`, `run-ngrok.sh`, `.env.example`, `README.md`, `test-auto-deploy.sh`
- Test: `stream/worker/test/box-routes.test.ts`, additions to `test/app.test.ts`

**Interfaces:**
- Consumes: `settlerFactory` (Task 5), `createPusher`, `fiberClient` (Task 6), `createScheduler`, `speechProbe` (Task 7).
- Produces:
  - `index.ts`: loops are `[namerFactory(llm), settlerFactory()]`. The extractor is no longer wired (its files stay until Plan 2). When `FIBER_URL` and `BOX_INGEST_TOKEN` are both set, the pusher and scheduler start; otherwise the worker logs that it runs unattached and serves only hand-started sessions.
  - `heartbeat.ts`: `buildHeartbeat(deps: { db, runner, scheduler, speechHealth: () => Promise<{ gpu: { used_mb: number; total_mb: number } | null } | null>, maxSlots, version })`: `lag_s` per session from the latest `health` event the runner saw (keep the last per session in memory in the runner or a small map fed from the hub); `version` from env `GIT_SHA` (`"dev"` when unset).
  - `GET /box` (bearer): `{ slots, max_slots, running: [...], waiting: [...], outbox: [{ session_id, depth }], set_aside: [{ session_id, reason, at }], last_push_ok_at, plan_at, attached: boolean }`.
  - `POST /sessions` accepts `source_id`; it is stored on the session. Without it the session is never pushed.
- Deploy files (yt-stream's, edited): stack directory `~/fiber-stream`, clone `~/projects/fiber`, compose project name `fiber-stream`, build contexts `../projects/fiber/stream/worker` and `.../stream/proxy`, **no `web` service**, database name `fiber_stream`, the worker gets `FIBER_URL`, `BOX_INGEST_TOKEN`, `BOX_ID`, `MAX_SLOTS`, `GIT_SHA`. Ports: api `127.0.0.1:8095`, speech `172.17.0.1:8101`, ngrok inspection `4045` — different from yt-stream's 8092/8100/4042 so the two stacks can exist side by side until cutover. `run-speech.sh` reads the code from `$CLONE/stream/speech` and writes data under `~/fiber-stream/data`. `auto-deploy.sh` diffs `stream/worker`, `stream/proxy`, `stream/speech`, `stream/deploy/compose.yaml`, does nothing when a commit touches none of them, and keeps the hold-while-a-session-runs rule. `README.md` is the runbook: first-time setup, the deploy key, the cutover checklist (stop yt-stream's compose and its three cron lines, free the GPU, start this stack, add its cron lines), and rollback (the reverse).

- [ ] **Step 1: Write the failing tests:** `GET /box` without a bearer → 401; with it → the shape above with `attached: false` when no Fiber config; `POST /sessions` with `source_id: 'fed-live'` stores it; the app test that lists loops (if any asserts on the extractor) is updated to expect none.
- [ ] **Step 2:** Run; expect failures. **Step 3:** Implement the worker changes. **Step 4:** `pnpm type-check && pnpm test`; expect PASS.
- [ ] **Step 5:** Edit the deploy files. Run `bash -n` on each script and `docker compose -f stream/deploy/compose.yaml config` with dummy env values (if docker is available) to prove they parse; run `stream/deploy/test-auto-deploy.sh` if it is self-contained.
- [ ] **Step 6:** Commit: `feat(stream): attach the worker to Fiber; box deploy files`.

### Task 9: Stage on the Monash box (no cutover)

**Files:** none in the repo, unless a fix is needed (then fix, test, commit).

Everything here runs through `../vps/monash.sh '<command>'` from `/root/ai/fiber/theo`. It must not disturb any running stack (see Global Constraints).

- [ ] **Step 1: Sync the code.** `tar cz --exclude=node_modules --exclude=.venv --exclude=__pycache__ --exclude=.pytest_cache --exclude='*.egg-info' --exclude=data stream | ../vps/monash.sh 'rm -rf ~/fiber-stream-dev && mkdir -p ~/fiber-stream-dev && tar xz -C ~/fiber-stream-dev'`.
- [ ] **Step 2: Speech tests on the box.** In the `diarize` conda env, with `PYTHONPATH=src` so the installed yt-stream package is not touched: `cd ~/fiber-stream-dev/stream/speech && source ~/miniforge3/bin/activate diarize && PYTHONPATH=src python -m pytest -q`. Expect PASS. Do not `pip install -e` here: that would repoint the env yt-stream's live speech service uses.
- [ ] **Step 3: Worker tests on the box.** Start a throwaway Postgres: `docker run -d --name fiber-stream-test-pg -e POSTGRES_PASSWORD=localdev -p 127.0.0.1:5439:5432 postgres:17-alpine`; run the tests in a container so no Node toolchain is installed on the host: `docker run --rm --network host -v ~/fiber-stream-dev/stream/worker:/app -w /app -e TEST_PG_PORT=5439 node:24-alpine sh -c "corepack enable && pnpm install --frozen-lockfile && pnpm type-check && pnpm test"`. Expect PASS. Then `docker rm -f fiber-stream-test-pg`.
- [ ] **Step 4: Live-edge clock check on a real stream.** With the GPU as it is (do not unload anything), run the source alone, no models: a short script in `~/fiber-stream-dev` that builds `YoutubeSource` with `live_edge` on a currently live source from `registry/sources.json`, reads 30 s of audio, and prints `started_at`, the wall time, and the HLS program date time if yt-dlp exposes it. Record the measured offset in the task report; the spec requires it under 60 s. If no listed source is live, say so and leave the check for the cutover.
- [ ] **Step 5: Prepare the stack directory.** `mkdir -p ~/fiber-stream/data`; copy `compose.yaml` and the three scripts from `~/fiber-stream-dev/stream/deploy` (scripts `chmod +x`); write `~/fiber-stream/.env` with mode 600 containing freshly generated `PG_PASSWORD` and `API_SHARED_SECRET` (`openssl rand -hex 32`, generated on the box, never echoed back), `FIBER_URL=https://fiber.ag`, `BOX_ID=monash`, `MAX_SLOTS=3`, and empty `BOX_INGEST_TOKEN=` and `CLAUDE_CODE_OAUTH_TOKEN=` for the owner to fill. Do not start anything, do not add cron lines, do not create an ngrok config.
- [ ] **Step 6: Report.** Test results from Steps 2 to 4, GPU memory in use and by which processes (`nvidia-smi --query-compute-apps=pid,used_memory,name --format=csv`), and the exact list of what the owner must do or confirm for the cutover (deploy key and clone, the two tokens, ngrok domain choice, stopping yt-stream, GPU room).

## Out of this plan (Plan 2)

Fiber pipeline: read-time `merged_into` resolution, the entity-link step, late names on filed claims, removing Fiber-side naming and voiceprints from `run.ts`. The `/box` page and the admin password. Deleting `speech/`, `src/speech.ts` and the rest, with the drop migration. Deleting claim extraction from `stream/worker`. The cutover itself.
