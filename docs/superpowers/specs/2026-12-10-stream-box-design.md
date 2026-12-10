# Stream box: one isolated YouTube service that pushes clean data to Fiber

Date: 2026-12-10. Status: awaiting approval.

## Intent

Fiber's live-broadcast path does not work: `speech/` (fiber-speech) has never run on a GPU, and the code that drives it is
spread through `src/`. A sibling project, yt-stream (`../yt-stream`), does the same job and has run on the Monash GPU box
since September. yt-stream is the ground truth.

We replace Fiber's stream code with one service folder, `stream/`, copied from yt-stream. It runs alone on the Monash box.
It captures YouTube streams, transcribes them, separates and names speakers, and pushes the cleaned result to Fiber over
HTTPS. Fiber's production database receives only clean data. Fiber's pipeline turns that data into claims.

The top priority is a service that runs. Trimming and tidying come after data flows.

## Goals

1. Every line of code that touches YouTube live streams, audio, the GPU or speaker naming lives in `stream/`.
2. The box service runs without Fiber being reachable, and catches up when Fiber comes back.
3. Fiber receives speaker turns and named speakers through one authenticated route, and its existing pipeline produces
   claims from them.
4. The box processes at most a set number of streams at once (slots), sized to the GPU, and an admin can watch and steer
   it from Fiber's web app: what runs, what waits, which sources are on, their priority, and the slot count.
5. The box has a small API of its own for health, listing sessions, and starting or stopping a session by hand, as a
   fallback for debugging.
6. The old code (`speech/`, `src/speech.ts`, Fiber-side naming and voiceprints) is deleted once the new path has produced
   claims from a real stream.

## Non-goals

- Claim extraction on the box. Fiber's `arguments` stage is the only claim extractor.
- Moving recorded-video caption fetching (`src/videos/fetch.ts`) to the box. That is the next project, with its own design.
  It keeps working unchanged because the tables it uses stay.
- Cross-session voice matching (voiceprints). Deleted now; rebuilt later from real data if wanted.
- Merging yt-stream and this service into one codebase. yt-stream is stopped on the box when this service starts.
- A dashboard on the box. Fiber's web app is the only UI. yt-stream's `frontend/` is not copied.
- Moving noise labelling (promo, replay and so on) to the box. See "Calls made in this design".

## Anti-goals

- The box never connects to Fiber's Postgres, and Fiber never needs to reach the box, for data or for control.
- A turn pushed to Fiber is never rewritten. Later knowledge (a name, a speaker merge) arrives as a change to the
  speaker row, not to the turn.
- A claim must not carry a wrong time. `said_at` drives the price-move windows, so a session's clock must be wall-clock
  accurate (see "Session clock").

## Constraints

- The Monash box accepts no inbound connections. It reaches out over HTTPS; its own API is published through the ngrok
  tunnel yt-stream already uses. Deploys are pulled by cron (`deploy/auto-deploy.sh`), not pushed.
- One RTX A5000 with 24 GB, shared with Ollama (Qwen). yt-stream's speech stack takes about 14 GB. Other users of the GPU
  are emptied out by hand when needed; this design does not manage them.
- Fiber's production Postgres listens on a Unix socket only. Fiber's only HTTP server is the Next.js app in `web/`, public
  at `https://fiber.ag`.
- `web/AGENTS.md`: this Next.js version differs from older ones; read `node_modules/next/dist/docs/` before writing routes.
- Fiber deploys on every push to `main` that changes code (`.github/workflows/deploy.yml`).

## Approaches considered

A. **Copy yt-stream into this repo as `stream/` and adapt it.** Same code that runs today, in the folder where it belongs.
   Inherits parts that are trimmed later. **Picked**: nearly the fastest route to running, and it ends where we want to be.

B. **Leave yt-stream untouched and add an exporter.** Fastest, but the code stays in another repo and keeps extracting
   claims nobody uses. Postpones the goal instead of reaching it.

C. **Write a new service from scratch.** Cleanest, slowest, and re-learns what yt-stream already solved (chunking for fast
   talkers, speaker merges, caption reading).

## Design

### Shape

```
Monash box                                              omarchy (fiber.ag)
  speech (Python, GPU)  --WS events-->  worker (TS)       Next.js route  --> Postgres
                                          segments, speakers, names         stream_sessions
                                          settle -> turns -> outbox  --POST /api/box/ingest-->  stream_segments
                                          scheduler       <--GET /api/box/plan--                stream_speakers
                                          control API (ngrok)                                    box_status
  box Postgres: raw events, words, diarization windows, llm calls, caption frames, outbox
```

### The service folder

`stream/` holds, copied from yt-stream at its current `main`:

| Path | From | Change |
|---|---|---|
| `stream/speech/` | `speech/` | none at first |
| `stream/worker/` | `backend/` | renamed; additions below |
| `stream/proxy/` | `proxy/` | none |
| `stream/deploy/` | `deploy/` | paths, stack name, no web container |

Not copied: `frontend/`, `docs/`, `.superpowers/`. A short `stream/README.md` replaces yt-stream's, and
`stream/docs/how-it-works.md` is carried over for reference.

Each package keeps its own tooling and is run from inside its folder, as in yt-stream. Nothing in `stream/` imports from
Fiber's `src/`, and nothing in `src/` or `web/` imports from `stream/`. The HTTP contract below is the only link.

### What the worker adds

1. **Turns.** A turn is a run of words by one speaker, built from stored segments with yt-stream's existing
   `segmentsToLines` and word-to-speaker assignment, then joined across segment boundaries while the speaker stays the
   same, cut before 600 characters (Fiber's current span limit).
2. **Settle.** Speaker labels change for a while after words arrive: diarization re-reads the last 60 s every 10 s and the
   registry merges speakers every 120 s. A turn is settled when the stream clock has passed its end by `settle_s`
   (default 180, a session setting), or the session has ended. A settled turn gets the next `seq` of its session (gapless,
   from 1) and is written to an outbox table. It is never changed after that. The open last turn of a live session is held
   back until it closes.
3. **Pusher.** Every 15 s, and at session end, the pusher posts unsent outbox turns in order, plus the current state of
   every session and speaker that changed since the last successful push, plus a heartbeat. On any failure it retries
   with backoff, from the same point. A 400 that names one session sets that session aside (shown in the control API)
   and the rest keep flowing. Recording never waits for the pusher.
4. **Scheduler.** Every 15 s the scheduler fetches the plan from Fiber (slot count, and each stream source with its
   priority and on/off switch) and makes the box match it. It checks which enabled sources are live (at most once a
   minute per source) and gives the slots to the live ones in priority order, then by id. A session whose source was
   switched off is stopped. When slots are full and a higher-priority source goes live, the lowest-priority running
   session is stopped to make room. A session that ends or dies gets its slot back on a later pass if its source is
   still live and still ranks. Sessions start at the live edge (see "Session clock") and with `extract: false`. If
   Fiber is unreachable the scheduler keeps its last plan. `MAX_SLOTS` in the box's `.env` is a hard ceiling the plan
   cannot exceed.

   A slot is the unit of capacity. A live session holds one for as long as it runs. The recorded-video project will
   add jobs that take a slot while they are transcribed and then free it; the scheduler is written so a second kind of
   work can ask for slots, but only live sessions exist in this project.
5. **Control API.** yt-stream's API, limited to: `GET /health` (no key), `GET /sessions`, `GET /sessions/:id` (status,
   counts, outbox depth, last push), `POST /sessions` (start by hand: a URL plus a `source_id` Fiber knows; without one the session stays on the box and is
   never pushed), `POST /sessions/:id/stop`. Bearer
   `API_SHARED_SECRET` on all but health. Other yt-stream routes may stay for debugging over an SSH tunnel but are not
   part of the contract.

The worker keeps everything yt-stream stores (raw events, word timings, diarization windows, name proposals, caption
frames, LLM calls) in the box's own Postgres. That is the box's data for monitoring and improvement; none of it is pushed.

### Session clock

Fiber computes when something was said as `started_at + t0`. In yt-stream today, ffmpeg starts from the HLS backlog and
reads it faster than real time (`docs/PROGRESS.md`, "Deferred"), so `started_at + t` can be minutes off the real time.
For Fiber that would misplace every price-move window.

yt-stream reads a live stream from the first second of the broadcast (`--live-from-start`, `speech/src/speech/source.py`)
and sets `started_at` to the time the session began, so `started_at + t` is wrong by the whole age of the broadcast.

Decided: a session joins at the live edge. What was said before it started, or during a restart gap, is not captured.
A restart makes a new session and a new episode; nothing is pushed twice.

Requirement: `started_at` is the wall-clock time at which the audio at `t = 0` was broadcast, within 60 seconds. The
builder chooses how (the time the first sample was read, or the HLS program date time) and adds a check that measures
the error on a real stream before the first production run.

### The contract (Fiber side)

Two route handlers in `web/app/api/box/`, both requiring `Authorization: Bearer <BOX_INGEST_TOKEN>`, compared in constant
time. Without the env var set, both answer 503.

**`GET /api/box/plan`** returns `{ slots, sources: [{ id, url, priority, enabled }] }` for `sources where kind = 'stream'`.

**`POST /api/box/ingest`** takes one JSON batch:

```
{
  "box_id": "monash",
  "heartbeat": { "at": iso, "slots_used": n, "max_slots": n, "outbox_depth": n,
                 "gpu_mem_used_mb": n|null, "gpu_mem_total_mb": n|null, "version": git sha,
                 "running": [{ "session_id": uuid, "source_id": text, "lag_s": n, "speakers": n }],
                 "waiting": [source_id, ...] },
  "sessions": [{ "id": uuid, "source_id": text, "video_id": text, "status": "starting|live|stopped|error",
                 "started_at": iso|null, "ended_at": iso|null, "error": text|null, "asr_model": text }],
  "speakers": [{ "session_id": uuid, "speaker_id": "S1", "merged_into": "S2"|null,
                 "name": text|null, "role": text|null, "name_source": "transcript|caption"|null,
                 "confidence": 0..1|null, "evidence": text|null }],
  "turns":    [{ "session_id": uuid, "seq": n, "t0": s, "t1": s, "speaker_id": "S1"|null, "text": text }]
}
```

Rules:
- Everything is an upsert in one transaction. Sessions and speakers take the newest state. A turn whose
  `(session_id, seq)` exists is left as it is. Sending a batch twice changes nothing.
- A turn for an unknown session, or a session with an unknown `source_id`, rejects the whole batch with 400 and a
  message naming the row. At most 500 turns per batch; more is 413.
- The answer is `{ ok: true, turns: <new rows> }`. The box treats any non-2xx as "not sent".

### Where the data lands in Fiber

The existing tables are the landing tables. Fiber's pipeline already reads them, production episodes point at them, and
the video path uses them, so reusing them is the shortest safe route.

| Pushed | Lands in | Notes |
|---|---|---|
| session | `stream_sessions` | `id` is the box's session id |
| turn | `stream_segments` | `seq`, `t0`, `t1`, `text`, `speaker` |
| speaker | `stream_speakers` | `label` = `speaker_id`; name, role, evidence, confidence; `method` = name_source |
| heartbeat | `box_status` (new) | one row per `box_id`, replaced on each push |

Two migrations. The first is additive only and ships in step 1, so the old code and its tests keep passing until they
are deleted. The second holds every drop and ships in step 6 with the deletions.

Additive (step 1):
- `stream_speakers`: allow `method = 'caption'`; add `merged_into text`; let `name` and `evidence` be null (a speaker exists
  before it has a name).
- `stream_sessions`: add `ended_at`.
- Create `box_status (box_id text primary key, at timestamptz, payload jsonb, received_at timestamptz)`.
- Create `box_settings (box_id text primary key, slots int not null default 2)`.
- `sources`: add `stream_enabled boolean not null default true` and `stream_priority int`, filled from `tier`. `fiber seed`
  sets them only when it inserts a source, so a change made in the web app survives a reseed.

Drops (step 6):
- `stream_sessions`: drop `remote_id`, `last_seq`, `named_seq`.
- `stream_segments`: drop `windowed`, after `src/videos/fetch.ts` stops writing it.
- Drop `session_voices` and `voiceprints`.

The box's `degraded` session status means the speech link died and nothing serves the session; it is pushed as `error` and counts as ended. Fiber's status list does not change.

Existing rows stay. Old sessions keep their ids; nothing references `remote_id` after the code below is deleted.

### What Fiber's pipeline does with it

Unchanged: `buildStreamEpisodes` (segments to episodes and spans), `noiseOnce`, `pendingWindows`, the `arguments` agent,
and everything after it.

Changed in `src/pipeline/`:
- A speaker label is resolved through `stream_speakers.merged_into` to the surviving label at read time, everywhere a
  label is joined to `stream_speakers` (`src/pipeline/streams.ts`, `run.ts`, `speaker.ts`, `clean.ts`, `src/cli.ts`,
  `web/lib/queries.ts`), because a merge can arrive after a span was built.
- A small step replaces Fiber-side naming: for each `stream_speakers` row with a name and no `entity_id`, link or create
  the person entity with the existing `speakerEntity` helper, then run the existing `assignSpeakers`. A name that changes
  on a later push is re-linked. Rows a human set or retracted are left alone.
- `run.ts` no longer calls `matchVoices`, `nameStreamSpeakers` or `storeVoiceprints`.

### The box page and the admin password

A page in the web app's Developer group, `/box`, visible to admins only:

```
Stream box   online, last seen 8 s ago      GPU 14.1 / 24 GB      Slots 2 of [2]

Running
  fed-live         priority 1   live 00:42:10   lag 6 s    3 speakers   [Turn off]
  bloomberg-live   priority 2   live 05:13:55   lag 9 s    7 speakers   [Turn off]

Waiting (live, no free slot)
  yahoo-finance    priority 2

Sources                              on/off   priority
  fed-live                           [on ]    1
  bloomberg-live                     [on ]    2
  cnbc-international                 [off]    2
```

- It reads `box_status`, `box_settings`, `sources` and `stream_sessions`. The box is shown offline when its last heartbeat
  is older than 90 s.
- Its controls write the desired state: the slot count (1 up to the box's reported `max_slots`), and each source's
  on/off switch and priority. There is no separate stop command: turning a source off stops its session, and the box
  acts within about 15 s. A session's lag is how far its transcription runs behind real time; rising lag is the sign
  to lower the slot count.
- **Admin password.** `ADMIN_PASSWORD` in Fiber's `.env`. A sign-in form sets a signed, http-only cookie; the page, its
  sidebar link and its write actions require it. With the variable unset nobody can sign in. Changing it signs
  everyone out. yt-stream's dashboard has this gate already (`frontend/lib/access.ts`, `frontend/proxy.ts`); it is the
  model. In this project the password guards the box page only; putting the other developer pages behind it is a
  small follow-up.

### Late names and already-filed claims

A name can reach Fiber after claims from that speaker were filed, and a caption name can replace a transcript name.
Decided: no re-extraction. A pipeline step points the speaker's existing claims (the claim's speaker and its `voices`
edge, `src/pipeline/merge.ts`) at the newly linked person, by code, with a `revisions` row for each change. Claim text
is not touched. Links a human set or retracted are left alone.

### Deleted from Fiber (after the new path has produced claims from a real stream)

- `speech/` (all of it), `src/speech.ts`.
- In `src/poll.ts`: the `watchStreams`/`pullStreams` calls, and `windowStreams` with its helpers (the older path that
  stored 90 s windows as `items`). `turnLines` moves or goes with its last caller. The `episode_items` linking of window
  items in `src/pipeline/streams.ts` goes with it.
- `src/speakers.ts` and the LLM naming in `src/pipeline/speaker.ts`, except `speakerEntity` and `assignSpeakers`, which
  move to a small module. `prompts/speakers/` and the speaker prompt folder go too.
- `src/pipeline/voiceprints.ts`, and the voiceprint reads and writes inside speaker retraction and undo
  (`src/identity.ts`, `src/edits.ts`).
- The stream eval in `src/eval.ts` that uses `closedWindows` and `windowItem`, with those helpers.
- `fiber stream start|stop|status` in `src/cli.ts`. Replaced by `fiber box status`, which prints `box_status` and the
  session rows from the database. Starting and stopping by hand is done against the box's control API with curl.
- Their tests; the speech step in `scripts/install.sh`; the speech sections of `README.md` and `docs/how-it-works.md`;
  `SPEECH_URL`/`SPEECH_TOKEN`.
- `web/lib/monitor.ts`, `web/lib/status.ts`, the status page and `PipelineFlow`: drop voiceprint and pull counters, add
  the box heartbeat (age, active sessions, outbox depth).

### Deploy

- **Box.** A clone of this repo at `~/projects/fiber`; the running stack in `~/fiber-stream` (compose file, `.env`,
  runner scripts, data, logs). `stream/deploy/auto-deploy.sh` is yt-stream's script with the paths changed: it rebuilds
  the worker image when `stream/worker` changed, the proxy when `stream/proxy` changed, restarts speech when
  `stream/speech` changed (still holding while a session runs), and ignores commits that touch nothing under `stream/`.
  Before first start, the yt-stream stack is stopped and its cron lines removed; its Postgres volume and data are left
  on disk. The new stack uses a fresh database, the same conda env and model cache, and the same ngrok tunnel.
- **Box `.env`** adds `FIBER_URL=https://fiber.ag`, `BOX_INGEST_TOKEN`, `BOX_ID=monash`, `MAX_SLOTS` (default 3).
- **Fiber.** `BOX_INGEST_TOKEN` and `ADMIN_PASSWORD` in the production `.env`. `deploy.yml` adds `stream/**` to `paths-ignore`, so a
  box-only change does not redeploy Fiber.

### Order of work

1. Fiber: additive migration, the two routes, tests. Deployed first; harmless with no box.
2. `stream/`: copy, rename, turns, settle, outbox, pusher, scheduler, session clock. Tested against a fake Fiber.
3. Fiber pipeline: merged-speaker resolution and the entity-link step; remove the three calls from `run.ts`.
4. Box: stop yt-stream, start the new stack, run one live source end to end.
5. Fiber: the admin password and the box page.
6. Fiber: late-name step; delete the old code, the drop migration, status pages and docs.
7. `stream/worker`: delete claim extraction (agent, prompts, extractor loop, claims tables' writers and routes) and the
   SSE code no route uses any more.

### Done means

- With the box running and a listed source live, its turns appear in `stream_segments` on production within
  `settle_s` + 60 s of being spoken, and `fiber pipeline` files claims from them with the speaker's name attached when
  the box found one.
- Stopping Fiber's web app for 10 minutes loses nothing: the outbox drains after it returns, with no duplicate rows.
- Restarting the box stack mid-stream starts a new session for the same source within a minute.
- The box never runs more sessions than the slot count. Lowering it, or switching a source off, on the box page stops
  the right session within 30 s; a higher-priority source going live takes a slot from the lowest one.
- Without the admin cookie, `/box` and its actions are refused.
- No stream capture, speech client or speaker-naming code is left in Fiber's `src/` outside `src/videos/` (the next
  project).

## Calls made in this design (not decided by the owner; correct any of them)

- **Noise labelling stays in Fiber for now.** It is a pipeline stage over spans that the claim windows wait on; moving it
  means a new prompt and loop on the box and a contract field. It is the first candidate to move once data flows.
- **Existing `stream_*` tables are the landing tables**, not a new schema.
- **`settle_s` = 180.** Live claims therefore trail speech by roughly 5 to 8 minutes end to end (settle, push, the 180 s
  claim window, the pipeline pass). Lowering it trades speaker accuracy for speed.
- **Slots start at 2, with a box ceiling of 3,** until GPU headroom is measured. The box does not size itself.
- **The admin password guards the box page only** in this project.
- **"Stop" is "turn the source off".** A stopped session of an enabled, live source would only start again.
- **Voice embeddings are not pushed.** Voiceprints are deleted outright.
- **The folder is named `stream/`**, the worker `stream/worker/`.
- **yt-stream's ngrok domain is reused** for the control API, since yt-stream is stopped.

## Left to the builder

- How a channel `/live` URL becomes a video id and a "live or not" answer (yt-dlp lives in the speech environment; the
  worker container has none).
- The session-clock mechanism and its measurement.
- Outbox table shape, backoff numbers, batch size under the 500 limit.
- Retention for raw audio recordings (about 2.8 GB per session-day) and caption images on the box: keep recording, add
  a sweep.
- Copy yt-stream's working tree, not only its committed `main`: `docs/how-it-works.md` and the ngrok fix in
  `deploy/run-ngrok.sh` are uncommitted there.
- Whether the SSE hub stays as an internal event bus in step 2 or is removed in step 6.
- Test layout, following each package's existing conventions.

## Needed from the owner before step 4

- A way for the box to clone this repo (a read-only deploy key if the repo is private).
- Values for `BOX_INGEST_TOKEN` (omarchy and the box) and `ADMIN_PASSWORD` (omarchy).
- Confirmation at that moment that yt-stream can be stopped and the GPU has room.
