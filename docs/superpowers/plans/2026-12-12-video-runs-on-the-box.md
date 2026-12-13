# Video Runs on the Stream Box Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An operator adds a YouTube link; the stream box runs it in a free slot beside live streams, separates speakers over the whole file, names them with the video's metadata, and Fiber files its claims.

**Architecture:** Fiber queues links in `videos` and offers them in the box plan. The box scheduler fills free slots with them. Speech gets a `whole` diarization mode that emits the events the worker already reads; the worker settles and pushes a video only once it is complete. Fiber's ingest accepts `video` sessions and hands them to the existing episode and `video-v1` steps.

**Tech Stack:** Node 26 + TypeScript (`src/`, `web/` Next.js, `stream/worker` Express + vitest), Python 3.10+ (`stream/speech`, pytest), Postgres.

**Spec:** `docs/superpowers/specs/2026-12-12-video-runs-on-the-box-design.md`

## Global Constraints

- Every test, build or script on this machine runs through `/root/ai/fiber/theo/.superpowers/capped <seconds> <command>` (3 GB, kill on timeout). One heavy command at a time. Never re-run a killed command unchanged.
- Test commands: root `pnpm test` (or `node --test test/<file>`), web `pnpm --dir web test`, worker `cd stream/worker && pnpm test` (needs Postgres on `TEST_PG_PORT`; the local container is on 5432), speech `cd stream/speech && .venv/bin/python -m pytest`.
- `web/lib/box.ts` and `stream/worker/src/push/fiber-client.ts` are copies of one contract: a field added to one is added to the other in the same task that needs it.
- Deploy order: Fiber before the box. An old box must keep working against the new Fiber (every new plan and ingest field is optional).
- `MAX_SLOTS` default is 5. Attempts limit is 3. Video length limit is 4 hours (14400 s). Whole-mode voiceprint `n = max(1, round(talk_s / diar_step_s))`. Keep-alive health event at least every 60 s.
- No guessed names: every name proof is verified in code.
- Writing style of the repo: comments say why, plain words, no em dashes.
- Commit after each task on branch `feat/video-runs`; no watermark lines unless the session's attribution rule says so.

## Review Focus

1. A link that is not one video (playlist, channel, garbage, a non-YouTube host): refused at `videos add` with a clear message, nothing queued. (Task 1)
2. A video stopped mid-run (slots lowered, cancel, box restart): no turns in Fiber, no attempt counted for `stopped`/`blocked`, the video runs again from the top. (Tasks 2, 6)
3. A recording with one speaker, or with nobody speaking: whole-file diarization returns one or zero speakers; the run completes, pushes its turns (speaker null where unknown) and is marked fetched. (Tasks 3, 6)
4. A description with no chapters, or chapters that are topics ("US Probing Megaspeed"): the `chapter` proof names nobody. (Task 7)
5. The hourly `fiber videos sync --latest 20` running while links are queued: link rows survive the prune. (Task 1)

---

### Task 1: Fiber queue for links

**Files:**
- Create: `db/migrations/042_video_links.sql`, `src/videos/links.ts`, `test/video-links.test.ts`
- Modify: `src/videos/fetch.ts` (fetch list and prune), `src/speech.ts` (`applySync` videos query), `src/cli.ts` (`videos add|cancel|queue`, usage line), `registry/sources.json`, `src/registry.ts` (source kind type, if it enumerates kinds), `test/videos-fetch.test.ts`

**Interfaces:**
- Produces:
  - Migration: `videos` gains `origin text not null default 'listed' check (origin in ('listed','link'))`, `images boolean not null default false`, `requested_at timestamptz`, `description text`, `channel text`; status check gains `'cancelled'`; `sources_kind_check` gains `'video'`; `stream_speakers_method_check` gains `'description'`; inserts source `youtube-links` (kind `video`, url `https://www.youtube.com`, tier 2, speech false).
  - `export const LINKS_SOURCE = 'youtube-links'`
  - `export function youtubeVideoId(url: string): string | null` (watch, youtu.be, /live/, /shorts/; null for playlists without `v`, channels, other hosts)
  - `export async function addLink(db: Db, url: string, opts?: { images?: boolean }): Promise<{ videoId: string; result: 'queued' | 'requeued' | 'already_fetched' | 'converted' }>` (throws `Error('not a YouTube video URL')`)
  - `export async function cancelLink(db: Db, videoId: string): Promise<boolean>`
  - `export async function linkQueue(db: Db): Promise<{ video_id: string; title: string; status: string; images: boolean; attempts: number; error: string | null; requested_at: Date | null; session_status: string | null }[]>`
  - `export const PLAN_VIDEOS_SQL`: link rows that are `pending` or (`error` and `attempts < 3`), ordered `requested_at, video_id`.

- [ ] **Step 1: Failing tests** in `test/video-links.test.ts` (use `withSchema` from `test/schema.ts`):
  - `youtubeVideoId`: `watch?v=abc123DEF_-`, `youtu.be/abc123DEF_-`, `/live/abc123DEF_-`, `/shorts/abc123DEF_-` give the id; `https://www.youtube.com/@solana`, `https://www.youtube.com/playlist?list=PL1`, `https://vimeo.com/1`, `'nope'` give null.
  - `addLink` new url: row with `source_id = 'youtube-links'`, `origin = 'link'`, `status = 'pending'`, `title = url`, `images` as passed, `requested_at` set; result `queued`.
  - `addLink` on a `fetched` row: `already_fetched`, row unchanged. On `error` with attempts 3 or `cancelled`: `requeued`, `status = 'pending'`, `attempts = 0`, `error` null. On a `listed` pending row: `converted`, `origin = 'link'`, source unchanged.
  - `addLink('https://www.youtube.com/@solana')` rejects with /not a YouTube video URL/ and inserts nothing.
  - `cancelLink`: a pending link becomes `cancelled` and returns true; a fetched one returns false and is unchanged.
  - In `test/videos-fetch.test.ts`: with `latest: 1` and no ids/match, a `link` row with `session_id null` is not deleted and is not in the fetch list (the fake yt-dlp is never called with its id).
  - `applySync` (in `test/speech-sources.test.ts`): a pending `link` row under a speech-on channel is not in `videos`.
- [ ] **Step 2: Run them, see them fail.** `.superpowers/capped 120 node --test test/video-links.test.ts`
- [ ] **Step 3: Write the migration and `src/videos/links.ts`; add `and v.origin <> 'link'` to `fetchVideos`' select and prune and to `applySync`'s videos query.**
- [ ] **Step 4: CLI.** `fiber videos add URL [--images]`, `fiber videos cancel VIDEO_ID`, `fiber videos queue` in the `videos` case of `src/cli.ts`; extend both usage strings.
- [ ] **Step 5: Run** the three test files plus `test/videos-schema.test.ts`, `test/box-schema.test.ts`, `test/registry.test.ts`. Expected: pass.
- [ ] **Step 6: Commit** `feat(videos): queue a YouTube link as a video run`.

### Task 2: Fiber side of the box contract

**Files:**
- Modify: `web/lib/box.ts`, `web/app/api/box/plan/route.ts` (comment only), `src/pipeline/streams.ts`, `src/pipeline/speaker.ts`, `web/lib/claims.ts`, `test/box-ingest.test.ts`, `test/streams.test.ts`, `test/speaker.test.ts`, `web/lib/claims.test.ts`
- Check: wherever the claims feed's source tabs are rendered (`rg -n "treasury" web/components web/app`) for the new group's label.

**Interfaces:**
- Consumes: Task 1's columns and `PLAN_VIDEOS_SQL` semantics (re-stated in SQL here; `web/` cannot import `src/`).
- Produces (the wire contract, both directions):
  - `Plan = { slots: number; sources: [...]; videos: { video_id: string; source_id: string; url: string; images: boolean; requested_at: string | null }[] }`
  - `IngestBatch.sessions[]` gains `kind?: 'live' | 'video'`, `complete?: boolean`, `error_kind?: 'failed' | 'blocked' | 'stopped' | null`, `media?: { title: string | null; channel: string | null; channel_id: string | null; description: string | null; published_at: string | null; duration_s: number | null } | null`.
  - `IngestBatch.speakers[].name_source` gains `'description'`.

- [ ] **Step 1: Failing tests** in `test/box-ingest.test.ts`:
  - `loadPlan` returns `videos` with the pending link, oldest `requested_at` first; omits `cancelled`, `fetched`, and `error` with attempts 3; a `listed` row is never offered.
  - `parseBatch` (whatever the validator is named) accepts a session with `kind: 'video'`, `complete: true`, `media`; rejects `kind: 'film'` with a 400 message; a batch without `kind` still parses as live.
  - `applyBatch` video session for an unknown `(video_id, source_id)`: `BatchRejected`. For a known one, status `live`: `stream_sessions.kind = 'video'`, `started_at` = `media.published_at`.
  - Final `stopped` + `complete: true` with two turns: `videos.status = 'fetched'`, `session_id` set, `title`, `channel`, `description`, `duration_s`, `published_at` from `media`; both `stream_segments` rows have `windowed = true`.
  - Final `error` + `error_kind: 'failed'`: `status = 'error'`, `attempts = 1`. `error_kind: 'stopped'` and `'blocked'`: `status = 'pending'`, `attempts = 0`. `stopped` without `complete`: treated as `failed`.
  - A final batch for a `cancelled` video leaves it `cancelled`. Sending the same final batch twice counts one attempt.
  - A speaker with `name_source: 'description'` is stored with `method = 'description'`.
- [ ] **Step 2: Failing tests elsewhere:** `test/streams.test.ts`: a video session whose `videos.title` is "Fed chair interview" gets an episode titled "Fed chair interview". `test/speaker.test.ts`: a `description` name with no matching person creates the person (as `caption` does); `test/voiceprints.test.ts`: a `description` name stores no voiceprint. `web/lib/claims.test.ts`: group `videos` selects claims whose episode source kind is `video`, and `crypto` no longer includes them.
- [ ] **Step 3: Run, see fail; implement.** In `applyBatch` the video branch mirrors `storeSession` in `src/speech.ts:89-142`; "first final status" is decided by the row's status before this upsert.
- [ ] **Step 4: Run** `node --test test/box-ingest.test.ts test/streams.test.ts test/speaker.test.ts test/voiceprints.test.ts` and `pnpm --dir web test`. Expected: pass.
- [ ] **Step 5: Commit** `feat(box): Fiber offers queued videos in the plan and accepts video sessions`.

### Task 3: Speech whole-file mode

**Files:**
- Modify: `stream/speech/src/speech/events.py`, `source.py` (probe metadata), `diarization.py`, `session.py`, `server.py` (lock)
- Test: `stream/speech/tests/test_diarization.py`, `test_session.py`, `test_source.py`, `test_events.py`

**Interfaces:**
- Produces:
  - `SessionConfig.diar_mode: Literal['rolling', 'whole'] = 'rolling'`
  - `class Media(BaseModel)`: `title, channel, channel_id, description: str | None`, `chapters: list[Chapter]` (`Chapter(t0: float, title: str)`), `tags: list[str]`, `published_at: str | None` (ISO UTC), `duration_s: float | None`
  - `Probe.media: Media | None`; `Source.media` set after the first probe; `SessionStarted.media: Media | None = None`
  - `Health.phase: Literal['reading', 'waiting', 'diarizing'] = 'reading'`, `Health.duration_s: float | None = None`
  - `MAX_WHOLE_S = 14400.0` in `session.py`
  - `diarize_whole(config, diarizer, audio: np.ndarray, registry: Registry) -> list[Event]` in `diarization.py`: `[SpeakerNew..., DiarTurns(window 0..len), SpeakerVoices]`, with each `Voice.n = max(1, round(speech_s / config.diar_step_s))`
  - `run_session(..., whole_lock: threading.Lock | None = None)`

- [ ] **Step 1: Failing tests.**
  - `test_diarization.py::test_whole_gives_one_window_and_talk_scaled_n`: FakeDiarizer returns two speakers with 300 s and 12 s of turns over a 400 s audio; events are two `speaker.new`, one `diar.turns` with `window == (0.0, 400.0)` and turns sorted by t0, one `speaker.voices` with `n == 30` and `n == 1`.
  - `test_whole_with_no_speaker`: diarizer returns `[]`; events are one `diar.turns` with no turns and no `speaker.voices`.
  - `test_session.py::test_whole_mode_diarizes_once_at_the_end`: a FileSource of the 3 s fixture, `diar_mode='whole'`; the fake diarizer is called exactly once with about 3 s of audio; event order ends `..., diar.turns, speaker.voices, session.ended(source_ended)`; no `diar.turns` before the last `asr.segment`.
  - `test_whole_mode_stopped_skips_diarization`: stop set mid-read; diarizer never called; `session.ended(stopped)`.
  - `test_whole_mode_refuses_live_and_long`: a source whose probe says live ends with `session.ended(error)` mentioning "live"; a 5 hour duration ends with an error mentioning "4 hours"; neither reads a frame.
  - `test_whole_mode_keeps_alive_while_waiting`: with `whole_lock` held by the test and an injected clock, a `health` event with `phase == 'waiting'` is yielded before the lock is released.
  - `test_source.py::test_probe_reads_media`: yt-dlp JSON with title, channel, channel_id, description, chapters, tags, timestamp, duration gives the matching `Media`; missing keys give None or empty lists.
- [ ] **Step 2: Run** `.superpowers/capped 300 .venv/bin/python -m pytest tests -x -q`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** The probe switches to one `yt-dlp -J` call (`--dump-single-json`) and reads live status, duration, media URL, release time, id, title and the media fields from it; `BlockedError` detection is unchanged. In whole mode the audio is read back from the recorder's `audio.raw` (int16 mono 16 kHz); when `record` is false it is accumulated in memory as int16. Waiting for `whole_lock` polls with a timeout so a health event goes out every 30 s; diarizing runs in a helper thread so the generator can keep yielding health events.
- [ ] **Step 4: Run all speech tests.** Expected: pass (the GPU test stays skipped).
- [ ] **Step 5: Commit** `feat(stream/speech): whole-file diarization for a recording, with the video's metadata`.

### Task 4: Worker contracts, storage and defaults

**Files:**
- Create: `stream/worker/db/migrations/012_video_runs.sql`
- Modify: `stream/worker/src/contracts.ts`, `src/config.ts`, `src/repositories/sessions.ts`, `src/push/fiber-client.ts`, `stream/deploy/compose.yaml`, `stream/deploy/.env.example`, `stream/worker/.env.example`
- Test: `stream/worker/test/config.test.ts`, `contracts.test.ts`, `repositories.test.ts`

**Interfaces:**
- Produces:
  - Migration: `sessions` gains `kind text not null default 'live' check (kind in ('live','video'))`, `media jsonb`, `complete boolean not null default false`, `error_kind text`.
  - `Session` gains `kind`, `media`, `complete`, `error_kind`; `NewSession.kind?: 'live' | 'video'`.
  - `sessions.setMedia(db, id, media)`, `sessions.markComplete(db, id)`, `sessions.setError(db, id, error, kind?: 'failed' | 'blocked' | 'stopped')` (default `failed`).
  - `SpeechEvent` contract: `session.started.media`, `health.phase`, `health.duration_s`; `SessionConfig.diar_mode`.
  - `fiber-client.ts` types as Task 2's contract.
  - `MAX_SLOTS` default 5.

- [ ] **Step 1: Failing tests:** config default `MAX_SLOTS: 5`; a `session.started` with `media` parses and one without still parses; `sessions.create({ kind: 'video' })` round-trips; `setError(id, 'x', 'stopped')` stores `error_kind = 'stopped'`.
- [ ] **Step 2: Run** `cd stream/worker && TEST_PG_PORT=5432 /root/ai/fiber/theo/.superpowers/capped 300 pnpm test` (check the local container's password matches `TEST_ENV`; if not, start `compose.local.yaml`'s Postgres instead). Expected: new tests fail.
- [ ] **Step 3: Implement; update the three env/compose defaults to 5.**
- [ ] **Step 4: Run tests and `pnpm type-check`.** Expected: pass.
- [ ] **Step 5: Commit** `feat(stream/worker): sessions have a kind; five slots by default`.

### Task 5: Scheduler gives free slots to videos

**Files:**
- Modify: `stream/worker/src/schedule/decide.ts`, `scheduler.ts`, `src/push/heartbeat.ts`, `src/routes/box.routes.ts` (state shape)
- Test: `stream/worker/test/decide.test.ts`, `scheduler.test.ts`, `heartbeat.test.ts`, `box-routes.test.ts`

**Interfaces:**
- Consumes: `Plan.videos`, `Session.kind`, `sessions.setError(..., 'stopped')`.
- Produces:
  - `decide(input: { slots; sources; live; running: Running[]; videos: PlanVideo[]; runningVideos: { sessionId: string; videoId: string; createdAt: number }[]; other: number }): Decision` with `Decision = { start; stop; waiting; startVideos: PlanVideo[]; stopVideos: string[] }`. `other` is the count of running sessions with no source (hand-started).
  - Heartbeat `running[]` gains `kind`, `video_id`, `progress: { read_s: number; duration_s: number | null } | null`; `slots_used` counts every running session.
  - Scheduler state gains `queued: string[]` (video ids waiting for a slot).

- [ ] **Step 1: Failing `decide` tests** (exact cases):
  - 5 slots, 2 live running, 4 videos queued, none running: `startVideos` is the 3 oldest; live untouched.
  - 5 slots, 5 videos running, a live source goes live: `start == []`, `waiting == ['a']`, `stopVideos == []`.
  - 2 slots, 2 live running (priorities 1 and 2), a priority-0 source goes live, 1 video queued: the priority-2 live session is stopped (as today), no video starts.
  - Slots lowered from 5 to 2 with 2 live and 3 videos running: `stopVideos` is all 3; lowered to 3: the 2 newest videos stop.
  - A running video whose id is not in `videos`: in `stopVideos`.
  - `other: 2`, 3 slots, 1 video queued, nothing else: one video starts.
  - Existing live-only tests pass with `videos: [], runningVideos: [], other: 0`.
- [ ] **Step 2: Failing scheduler tests:** a planned video is started with `kind: 'video'`, `sourceId`, `sourceUrl = url`, config `{ live_edge: false, extract: false, diar_mode: 'whole', captions: false, name: false }` (`captions: true` when `images`); a video stopped by the plan gets `setError(..., 'stopped')` after `runner.stop`; a video session that ends within 120 s backs its video id off for 60 s; a start that throws does the same; while one video's session error says YouTube refused, no other video starts for 5 minutes.
- [ ] **Step 3: Run, see fail; implement.** Videos need no probe. `runningVideos` come from `runner.live()` rows with `kind === 'video'`.
- [ ] **Step 4: Heartbeat tests then code:** `slots_used` counts a hand-started session; a video entry has `lag_s: null` and `progress.read_s` = last segment end.
- [ ] **Step 5: Run worker tests and type-check.** Expected: pass.
- [ ] **Step 6: Commit** `feat(stream/worker): queued videos take the slots live streams leave`.

### Task 6: Recorded mode in the worker

**Files:**
- Modify: `stream/worker/src/ingest/session-runner.ts`, `settler.ts`, `speaker-tracker.ts`, `captioner.ts` (only if its spans are judged before turns exist), `promos.ts` call site, `src/push/pusher.ts`, `src/ingest/recover.ts`, `src/index.ts`
- Test: `stream/worker/test/session-runner.test.ts`, `settler.test.ts`, `pusher.test.ts`, `recover.test.ts`

**Interfaces:**
- Consumes: Task 4's session fields; Task 3's event order (`speaker.new*`, one `diar.turns`, `speaker.voices`, `session.ended`).
- Produces: `sessions.complete` set when a video session's `diar.turns` is stored; ingest batch session carries `kind`, `complete`, `error_kind`, `media`.

- [ ] **Step 1: Failing tests.**
  - Runner: `session.started` with `media` stores it; the `diar.turns` of a video session sets `complete`; a video session's idle watchdog is not tripped by health events with `phase: 'diarizing'` (they are events, so this only pins that health re-arms it).
  - Settler: for a video session, runs with a finite `upTo` append nothing; the final run on a complete session appends every turn with its speaker and marks settled; the final run on an incomplete session appends nothing and still marks settled. Promo `hearTurns` is not called for a video session.
  - Tracker: one `diar.turns` covering 0 to 7200 s over 600 stored segments re-labels all of them and publishes at most one hub event for the segments (`segments.updated` with a count) instead of 600.
  - Pusher: a video session's batch carries `kind: 'video'`, `complete`, `error_kind`, `media`; an incomplete stopped video is finalised with zero turns sent; a degraded video sends status `error` with `error_kind: 'failed'`; one stopped by the scheduler sends `'stopped'`; an error text matching the YouTube refusal wording sends `'blocked'`.
  - Recover: an orphaned video session becomes degraded with `error_kind = 'failed'`.
  - A recording with no speakers (`diar.turns` with no turns): complete, its turns are pushed with `speaker_id: null`.
- [ ] **Step 2: Run, see fail; implement.** The settler factory reads the session's kind once at creation. The end-of-run order is fixed by the runner's `release`: captioner finish, then the naming loop's final run (Task 7), then the settler's; make `release` run a video session's flushes in that order rather than in parallel.
- [ ] **Step 3: Run worker tests and type-check.** Expected: pass.
- [ ] **Step 4: Commit** `feat(stream/worker): a video settles and pushes only once its whole-file turns are in`.

### Task 7: Naming a recording

**Files:**
- Create: `stream/worker/src/agents/prompts/name-video/v1.md`, `src/pipeline/video-naming.ts`, `src/agents/name-video.ts`, `src/ingest/video-namer.ts`, `test/video-naming.test.ts`, `test/video-namer.test.ts`
- Modify: `src/agents/prompts/registry.ts` (new step), `src/contracts.ts` (`name_source` gains `description`; `VideoNameConfig`), `src/repositories/speakers.ts` (`setName` takes a source), box migration `012` if `speakers.name_source` has a check, `src/index.ts` (loop wired before the settler)

**Interfaces:**
- Consumes: `Session.media` (`chapters: { t0, title }[]`), settled-order guarantee from Task 6, `judgeProposals`' quote rules in `pipeline/naming.ts`.
- Produces:
  - `VideoNameConfig = { video_name: boolean (default true), video_name_model: 'sonnet', video_name_prompt: 'v1', video_name_max_chars: 120000 }`
  - `personName(raw: string): string | null` (port of `src/videos/captions.ts:57-65`, same word list)
  - `chapterPeople(chapters): { t0: number; t1: number | null; name: string; role: string | null; line: string }[]` (name and firm split on the first comma, or on a known-firm tail when there is none; a chapter with no person is dropped)
  - `listedPeople(media): string[]` (chapter people plus tags that pass `personName`)
  - `correctSpelling(name: string, listed: string[]): string` (exactly one listed person with the same first name and last name within edit distance 2, or the same last name and no other; else the name unchanged)
  - `renderVideoWindow(media, roster, lines, maxChars): string`
  - `judgeVideoProposals(proposals, ctx: { lines; speakers; talk: Record<string, { total: number; inRange(t0, t1): number }>; media }): Judged[]` where a proposal is `{ speaker_id, name, role, proof: 'quote' | 'chapter' | 'sole', confidence, quote }`

- [ ] **Step 1: Failing tests in `test/video-naming.test.ts`:**
  - `chapterPeople`: `"00:25:13 - Katrina Dudley, Franklin Templeton"` gives name "Katrina Dudley", role "Franklin Templeton"; `"US Probing Megaspeed"` and `"Trading Diary | Kohls, US CPI"` give nothing.
  - `correctSpelling('Jonathan Farrow', ['Jonathan Ferro', 'Lisa Abramowicz'])` is "Jonathan Ferro"; with two Ferros listed it is unchanged; `'Cathie Wood'` with no close match is unchanged.
  - `quote` proof: accepted when the quote is a transcript line containing a word of the name as transcribed or as corrected; rejected below 0.7, for a speaker not in the transcript, and for a speaker holding a caption or voiceprint name.
  - `chapter` proof: accepted at confidence 0.8, `name_source: 'description'`, when the speaker holds 60% of talk in the chapter's range and more inside than outside. Rejected when the share is 40%; when the speaker talks more outside the range (a host); when the quoted line is not in the description exactly; when the chapter is a topic.
  - `sole` proof: accepted at 0.85 with one speaker at 95% of talk and a title "Fireside - Raj Gokal (Solana Labs)" quoted exactly; rejected at 80%; rejected when the title names two people.
  - The same name proposed for two speakers by non-quote proofs: both rejected.
  - `renderVideoWindow`: under the limit the whole transcript is present; over it the output holds the first 300 s, each speaker's first 3 lines, and lines within 60 s of each chapter start, and is under the limit.
- [ ] **Step 2: Failing tests in `test/video-namer.test.ts`** (fake LLM): the loop makes no call on a finite tick and exactly one on its final run; nothing is called when every speaker already holds a fixed name, when the session is incomplete, or when `video_name` is false; an accepted `chapter` proposal writes `name_source = 'description'`, role and the description line as the quote; every proposal is stored with its verdict; a model failure leaves the session to settle.
- [ ] **Step 3: Run, see fail; write the prompt and the code.** The prompt's rules mirror `name/v1.md` (empty list is a good answer, no world knowledge) and add: use the description's spelling, give the `proof`, never name from a list of hosts alone.
- [ ] **Step 4: Run worker tests and type-check.** Expected: pass.
- [ ] **Step 5: Commit** `feat(stream/worker): name a recording's speakers once, with its description and chapters`.

### Task 8: Video runs on the status page

**Files:**
- Create: `web/lib/video-runs.ts`, `web/lib/video-runs.test.ts`, `web/app/api/videos/route.ts` (GET list, POST add), `web/app/api/videos/[id]/cancel/route.ts`, `web/components/VideoRuns.tsx`
- Modify: `web/app/status/page.tsx`, `web/lib/box.ts` (heartbeat fields read for the panel), `web/lib/admin.ts` (reuse its admin check)

**Interfaces:**
- Consumes: `videos` columns; the heartbeat's `running[].kind/video_id/progress`. `web/` cannot import `src/`: `youtubeVideoId` and the add/cancel SQL are restated in `web/lib/video-runs.ts`, and a test pins that both copies agree on the Task 1 URL cases.
- Produces: `listRuns(db)`, `addRun(db, url, images)`, `cancelRun(db, videoId)`; `type RunState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'`.

- [ ] **Step 1: Failing tests:** state mapping (`pending` with a live session is `running`, without one `queued`; `error` with attempts under 3 is `queued` with its last error shown; attempts 3 is `failed`); POST without the admin cookie is 401; a bad URL is 400 with "not a YouTube video URL".
- [ ] **Step 2: Implement lib and routes; build `VideoRuns`** in the look of `SpeechSources.tsx`: URL field, "Analyse the picture" checkbox, Add button (admin only); rows of title or URL, state, progress when running, requested time, error, Cancel.
- [ ] **Step 3: Run** `pnpm --dir web test`, then `.superpowers/capped 600 pnpm --dir web build`. Expected: pass and build.
- [ ] **Step 4: Look at it.** Start the web app against the local database, add a link, see it queued, cancel it.
- [ ] **Step 5: Commit** `feat(web): add and watch video runs on the status page`.

### Task 9: Pipeline page as a graph, two scenarios

**Files:**
- Modify: `web/lib/pipelines/types.ts`, `layout.ts`, `layout.test.ts`, `stream.ts`, `index.ts`, `pipelines.test.ts`, `web/components/PipelineDiagram.tsx`
- Create: `web/lib/pipelines/fiber-steps.ts` (the shared Fiber steps), `web/lib/pipelines/video.ts`

**Interfaces:**
- Produces: `Step` gains `id: string`, `after?: string[]` (default: the previous step), `lane?: 'audio' | 'picture' | 'names'`, `optional?: string` (the condition, shown on the node). `PIPELINES = [STREAM, VIDEO]` with labels "Live stream" and "Recorded video". `layoutPipeline` returns edges for every `after` pair.

- [ ] **Step 1: Audit.** Read each step of `stream.ts` against the code it names and list what is wrong or missing in the commit message. Known: no picture capture, no on-frame text reader (`speech/captions.py` `CaptionGate`, `RapidReader`), no caption naming call (`worker/ingest/captioner.ts`), known voices and promos folded into one sentence, slots and the scheduler one sentence, heartbeat fields out of date.
- [ ] **Step 2: Failing tests:** every `after` id exists and the graph has no cycle; each pipeline has exactly one `in` and one `out`; the live pipeline has a step in lane `picture` whose output reaches the step "Name speakers", and so does one in lane `audio`; the video pipeline's picture steps all carry `optional`; both pipelines end with the same Fiber step ids; layout puts two steps with the same `after` in different columns and returns one edge per `after` pair; no two nodes overlap. The migrations-column test runs over both pipelines.
- [ ] **Step 3: Implement** the model, a layered layout (rank = longest path from the input; lanes are columns within a band), the two pipeline files and the diagram's edges and optional badge.
- [ ] **Step 4: Run** `pnpm --dir web test` and the build; open `/pipeline` in a browser for both tabs and check the lanes read correctly at 1440 px wide.
- [ ] **Step 5: Commit** `feat(web): Pipeline page shows the picture path beside the audio path, for live streams and recorded videos`.

### Task 10: Docs

**Files:** `docs/how-it-works.md`, `stream/docs/how-it-works.md`, `stream/README.md`, `stream/deploy/README.md`, `README.md` (if it lists commands)

- [ ] **Step 1:** Add video runs to each: the commands, the plan and ingest fields, the scheduler rule, whole-file mode, the naming proofs, `MAX_SLOTS=5`, deploy order. Correct any sentence the change makes false (`rg -n "MAX_SLOTS|only live|hand-started" docs stream`).
- [ ] **Step 2: Commit** `docs: video runs on the stream box`.

### Task 11: On the box

- [ ] **Step 1:** Find how the box is reached (`../vps/monash.sh`, `pnpm ssh`) and check its state read-only: the stack's `.env` `MAX_SLOTS`, the running commit, the worker's `GET /box`.
- [ ] **Step 2:** With the user's go-ahead to deploy, after Fiber has the new routes: run one short video (under 10 minutes), then a 2-hour programme, with a live stream running. Record whole-file diarization time and GPU memory, live lag during the run, and the speakers found against yt-list's result for the same video.
- [ ] **Step 3:** If live lag grows, set `max_speed` on video sessions (scheduler config) and measure again. Write the numbers into the spec's "To measure" section and commit.
