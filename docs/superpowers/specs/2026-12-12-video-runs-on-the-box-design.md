# Video runs on the stream box: recorded YouTube links share the slots with live streams

Date: 2026-12-12. Status: awaiting approval.

## Intent

The stream box (`stream/`) turns live YouTube streams into speaker turns and pushes them to Fiber, which extracts
claims. It only knows live streams. A recorded YouTube video can reach Fiber today only as YouTube's own captions
(`src/videos/fetch.ts`): no audio, no voices, one video at a time, and only for a channel's listed uploads.

We want to hand the box a YouTube link and get the same result a live stream gives: transcript, separated and named
speakers, claims. Video runs and live streams draw on the same slots. Several links queue; as many run at once as there
are free slots.

A recording is not a stream that arrives fast. Its length is known and all of it is there, so speakers are separated
once over the whole file, and named once with the video's own title, description and chapters as context.

## Goals

1. An operator adds a YouTube link (command line or the status page). It is queued, run on the box, and its claims
   appear in Fiber with no further step.
2. Live streams and video runs share one slot count. The box ceiling `MAX_SLOTS` defaults to 5.
3. Queued videos run side by side when slots are free, oldest request first.
4. A recording's speakers are separated in one pass over the whole audio, not minute by minute.
5. Speakers of a recording are named in one pass that reads the title, channel, description, chapters and tags beside
   the transcript.
6. Reading the picture for on-screen names is a per-run option, off by default.
7. The Pipeline page shows what really runs: the picture path beside the audio path, where they meet, and the two
   scenarios (live stream, recorded video).

## Non-goals

- Channel uploads through the box. Only links an operator adds are run. `fiber videos sync` (captions) and the old
  `speech/` service with `/speech/sync` stay as they are. Offering a speech-on channel's pending uploads to the box
  later is a change to one query (see "Later").
- A second transcription engine (WhisperX). Transcription is the box's own, unchanged.
- Whole-file diarization for live streams.
- Pausing and resuming a video run. A run that is stopped or fails starts again from the top.
- Playlists and channel URLs as links. One link is one video.
- Claim extraction on the box. Fiber's `arguments` stage with prompt `video-v1` stays the only extractor for videos.

## Anti-goals

- A guessed speaker name. A wrong name is shown beside every line and claim of that voice. Unknown stays unnamed.
- A video run that makes live streams fall behind real time.
- A failed attempt that leaves half a transcript, or claims, in Fiber.
- A hand-started session that runs on top of the slots (possible today; see "Slots").

## How it works today (what this builds on)

- **Plan.** Every 15 s the box worker reads `GET /api/box/plan` (`web/lib/box.ts` `loadPlan`): `{ slots, sources }`,
  sources being `kind = 'stream'` only. `stream/worker/src/schedule/scheduler.ts` probes each source, and
  `decide()` gives slots to the live ones by priority. Every session it starts has `live_edge: true`.
- **Speech.** `stream/speech` runs one thread per session: frames in, chunks transcribed (Whisper large-v3), and every
  10 s the last 60 s diarized (pyannote) and matched to session-wide ids by a registry (`diarization.py`,
  `registry.py`). `YoutubeSource` without `live_edge` already reads a recording from its first second to its end.
  The diarizer is `diarize(audio) -> [LocalSpeaker(label, embedding, turns)]` and takes any length.
- **Worker.** `session-runner.ts` stores events; `speaker-tracker.ts` re-labels words on each `diar.turns`;
  `settler.ts` writes a turn to the outbox 90 s after it ends (write-once); `namer.ts` asks a model every 60 s who
  speaks in the last 3 minutes, transcript only, each name proved by an exact quote; `captioner.ts` names from
  on-screen captions; `voice-matcher.ts` names from the voices Fiber knows; `pusher.ts` sends sessions with a
  `source_id` to `POST /api/box/ingest`.
- **Fiber.** `applyBatch` refuses a session whose source is not `kind = 'stream'`. `stream_sessions.kind`
  (`live | video`) and the `videos` table exist from the captions path. `buildStreamEpisodes` spans a `video`
  session once `videos.session_id` points at it, and `pendingWindows(scope 'video')` argues it with `video-v1`.
- **yt-list** (`../yt-list`) queues runs in a `diarization_jobs` table, diarizes the whole file in one WhisperX and
  pyannote pass, and names speakers in one call that reads title, channel and description. Its later namer design uses
  description chapters (`00:25:13 - Katrina Dudley Franklin Templeton`) and tags for spellings.

## Approaches

**A. Run a recording through the live engine, faster than real time.** One code path. Rejected: who is who is decided
a minute at a time, so a guest at minute 3 and again at minute 50 can become two speakers; every second is diarized six
times; the known length buys nothing.

**B. A second, offline engine on the box, as yt-list has (WhisperX).** Best-known quality. Rejected: two transcription
stacks on one GPU, and its output would have to be fitted to the box's voiceprints, naming and push.

**C. A recorded mode inside the same service. (Chosen.)** Same slots, capture, transcription, naming store, voiceprints
and push. What differs is what a recording allows: diarize once over the whole file at the end, name once with the
video's metadata, settle and push once. The diarizer and every event the worker reads are reused.

The user picked C after asking what "reuse the live engine" meant; A was the first proposal and was withdrawn.

## Design

### 1. Queueing a link (Fiber)

- `fiber videos add URL [--images]` and a form on `/status` (admin only, like the speech switches) add one row to
  `videos`. The URL must be a single YouTube video (watch, youtu.be, live or shorts form); anything else is refused.
- New columns on `videos` (one migration): `origin text not null default 'listed'` (`listed | link`),
  `images boolean not null default false`, `requested_at timestamptz`, `description text`, `channel text`. Status
  gains `cancelled`.
- Fiber makes no YouTube lookup when a link is added. The row starts with the URL as its title; the box reports the
  real title, channel, description, upload time and length with the session (below) and Fiber fills them in.
- `videos.source_id` is required. A link is filed under the one source `youtube-links` (new, seeded, kind `video`,
  never polled). When the box reports a channel id that matches an existing YouTube channel source, Fiber does not move
  the row: one source keeps the rule simple. (Builder may add the channel name to the episode title.)
- Adding a link that is already in `videos`: if it is `fetched`, say so and do nothing; if it failed or was
  cancelled, reset it to `pending` with `attempts = 0`; if it is a `listed` row not yet fetched, turn it into a
  link run (`origin = 'link'`).
- `fiber videos cancel VIDEO_ID` (and a button) sets `cancelled`. `fiber videos queue` lists link runs with their
  state.
- **The other video paths must leave link rows alone.** `fetchVideos` (`src/videos/fetch.ts`) skips
  `origin = 'link'` rows in both its fetch list and its `--latest` prune, which today deletes every unfetched row
  outside the window and would delete queued, failed and cancelled links each hour. `applySync` (`src/speech.ts`)
  skips them too, so the old speech service never runs one a second time. These two filters are the only edits to
  those paths.
- `sources.kind` gains `video` in its check constraint (same migration).

### 2. The plan carries videos

`GET /api/box/plan` adds `videos: [{ video_id, source_id, url, images, requested_at }]`: link runs that are
`pending`, or `error` with under 3 attempts, oldest request first. A run stays in the list while it runs, so its
absence means "stop it" (a cancel). An older box ignores the key.

### 3. Slots and the scheduler (box worker)

- Box `sessions` gains `kind text not null default 'live'` (`live | video`). `MAX_SLOTS` defaults to 5 in
  `config.ts`, `compose.yaml` and both `.env.example` files.
- One slot count for both kinds. Each tick: live sources are placed first exactly as today, counting running videos as
  taken slots; queued videos then take what is free, oldest first.
- A running video is never stopped to make room. A live stream that goes live while every slot is busy waits, as it
  does today when higher-priority streams hold the slots, and is shown as waiting. The scheduler stops a video only
  when it left the plan (cancelled) or the slot count was lowered below what is running; lowering stops videos before
  live streams, newest first.
- Live preemption among live streams is unchanged, and never counts a video as a candidate to stop.
- A video whose session dies young is backed off like a source (60 s doubling to 30 min), keyed by video id. A lookup
  YouTube refused holds all video starts for the scheduler's existing refusal wait, and is reported as blocked.
- A session the scheduler stops (cancel, or slots lowered) ends as an error with the reason `stopped`, never as a
  clean stop: see "Complete or not" below.
- A video session is created with `source_id`, `kind: 'video'`, and config
  `{ live_edge: false, extract: false, diar_mode: 'whole', captions: <images> }`.
- **Hand-started sessions.** `POST /sessions` on the box keeps working for debugging, but a session with no
  `source_id` now counts against the slots in `decide()` and in the heartbeat's `slots_used`, so it can no longer
  oversubscribe the GPU. It is still not pushed to Fiber.
- The heartbeat's `running[]` gains `kind` and `video_id`; a video's `lag_s` is null and it reports
  `progress` (seconds read of the video's length) instead.

### 4. Recorded mode in speech

- `SessionConfig.diar_mode: 'rolling' | 'whole'`, default `rolling`. `whole` is refused for a live read.
- Transcription is unchanged: chunks are cut and transcribed as the audio is read, at full download speed, and
  `asr.segment` events go out as they do now. Words carry no speaker yet.
- With `whole`, no window is diarized during the read. At the end of the audio the whole recording is diarized in one
  call, taken from the session's recording on disk (`audio.raw`), not held twice in memory. The result goes through a
  fresh registry once, so ids are `S1..Sn` and each has its voiceprint. A voiceprint's `n` counts the windows it
  averages, and the box and Fiber only trust a voice at `n >= 3` (matching) or `n >= 5` (known voices); one pass
  would give every speaker `n = 1`. In whole mode `n` is the speaker's talk time divided by the rolling step
  (`round(talk_s / diar_step_s)`, at least 1), which is about what a live session would have counted for the same
  speech, so no threshold changes and a recording's print never outranks a live one unfairly. Speech then sends what the worker already
  reads: `speaker.new` per speaker, one `diar.turns` whose window is the whole recording, one `speaker.voices`,
  then `session.ended`.
- One whole-file diarization runs at a time on the box (a lock in speech); others wait their turn. Live windows are not
  behind that lock. While a session waits for the lock or diarizes, speech sends a health event at least every 60 s:
  the worker closes a link that is silent for 300 s.
- The start lookup also returns the video's metadata: title, channel, channel id, description, chapters, tags, upload
  time, duration. It travels in `session.started` as `media`. A video longer than 4 hours is refused with a clear
  error (my call: whole-file memory is unmeasured past that; the limit is one constant).
- With `captions: false` (the default for a video run) no picture is downloaded at all. With `--images` the picture
  is read beside the audio as a recording read does today.

### 5. Recorded mode in the worker

- **No early settling.** For a `video` session the settler does only its final run, after the whole-file turns have
  landed: turns are write-once, so a turn settled before diarization would be pushed with no speaker for ever. Nothing
  but the session's state reaches Fiber until the run ends.
- **Tracker.** The one `diar.turns` re-labels every stored segment. It must handle a window of hours (thousands of
  turns and segments) in one pass without publishing an SSE event per segment being a problem; batch if needed.
- **Captions (when on).** Caption spans are judged after the whole-file turns exist, since "who spoke while this name
  was on screen" needs them. The order at the end of a run is: turns, known voices, captions, the naming pass, settle.
- **Naming pass.** The rolling namer is off for a video. One pass runs at the end (below).
- **Complete or not.** A video session is complete only once its whole-file `diar.turns` has been stored. Only a
  complete session settles turns; the settler's final run and the pusher's sweep write nothing for an incomplete one
  and still mark it settled, so it is finished with no turns. The session sent to Fiber carries `complete` and, when
  it failed, `error_kind`: `failed`, `blocked` (YouTube refused the lookup) or `stopped` (the scheduler or an
  operator stopped it).
- **Known voices** work as now: the voice matcher on `speaker.voices`.
- **Promo detection is off for a video session.** It remembers words aired before per source, and every link shares
  one source; a second attempt at the same video would also count as a repeat airing. Fiber's noise labels still keep
  a recording's promos out of claims. The `sole` proof below therefore counts all talk.
- **Session meta.** The worker keeps `media` on the session and sends it with the session in the ingest batch.
- A box restart mid-run marks the session degraded as today; Fiber counts a failed attempt and the plan offers the
  video again.

### 6. Naming a recording's speakers

One model call per run (two at most, see size), new prompt `name-video/v1`, model as `name_model`.

- **Input:** title, channel, description (chapters included), tags; the speaker roster with each one's talk time and
  any name it already holds (known voice, caption); the transcript as `[mm:ss S3] text` lines. Up to a size limit the
  whole transcript is sent. Past it: the first 5 minutes, each speaker's first lines, and 60 s either side of every
  chapter start.
- **Metadata gives the roster and the spelling.** When the transcript says "Jonathan Farrow" and the description lists
  Jonathan Ferro, the name is stored as the description spells it. A name is corrected this way only when exactly one
  listed person matches (same first name, last name within two letters, or the same last name and no other).
- **Every name must be tied to a voice by one of three proofs**, checked in code, not trusted from the model:
  1. `quote`: as today. An exact transcript line that says the name (introduction, self-introduction, addressed and
     answering, thank-you). Confidence as the model gives it, floor 0.7.
  2. `chapter`: a description line `<time> - <Name>, <Firm>` copied exactly, whose name reads as a person (2 to 4
     capitalised words, no organisation word, as `personName` in `src/videos/captions.ts` judges). The speaker must
     hold at least half of the talk time between that chapter's start and the next, and must have more talk inside that
     range than outside it (which rules out a host). Confidence 0.8.
  3. `sole`: the video has one voice with at least 90% of the talk, and the title or description names
     exactly one person, quoted exactly. Confidence 0.85.
- **Never from a list alone.** "Hosts: Ferro, Abramowicz, Hordern" says who is in the video, not which voice is whose.
- **Order of trust is unchanged:** a known voice, then a caption name, then this pass. The pass never renames those.
- **Recorded how it was found.** `name_source` gains `description` for proofs 2 and 3; proof 1 stays
  `transcript`. The evidence stored is the quoted line.
- Every proposal is stored with its verdict and reason, as the live namer's are.

### 7. What Fiber does with a video session

- The ingest batch's session gains `kind` (`live` when absent) and optional `media`. `web/lib/box.ts` and
  `stream/worker/src/push/fiber-client.ts` are copies of one contract and change together.
- A `video` session is accepted when `(video_id, source_id)` is a row of `videos`; otherwise refused as today.
- `stream_sessions.kind = 'video'`; `started_at` is the upload time from `media` (the clock every `said_at` is
  counted from, as the captions path does), falling back to the request time when YouTube gives none.
- Its turns are stored `windowed = true`, so `poll`'s live windowing leaves them to episodes.
- The first final status settles the video, as `src/speech.ts` does. `stopped` with `complete` sets
  `status = 'fetched'`, `session_id`, title, channel, description, `published_at`, `duration_s`. Anything else
  final is a failed attempt: `error_kind = 'failed'` counts one; `blocked` and `stopped` count none, so a refusal
  by YouTube or a lowered slot count never uses up the three tries. A `cancelled` video stays cancelled.
- From there the existing steps run: `buildStreamEpisodes`, noise labels, `matchVoices`, `assignSpeakers`,
  `pendingWindows(scope 'video')` with `video-v1`. One edit: `buildStreamEpisodes` titles a video session's
  episode with the video's title, where it now builds a title from the source id and the start time.
- **Where link claims show.** The claims feed groups by source kind (`web/lib/claims.ts`: live, treasury, macro,
  crypto). Open question for the user; see the end of this document.
- `stream_speakers.method` gains `description`. A `description` name may create the person, like a caption name:
  its spelling comes from the publisher, not from speech recognition.
- **Voiceprints.** Fiber keeps a person's voiceprint only from a caption name or a human (`storeVoiceprints`). A
  `description` name does not add one: a chapter can sit on the wrong voice, and a wrong voiceprint spreads. This
  corrects what was said in the conversation ("names found this way also store voiceprints"). A video run with
  `--images`, or a human confirming a name, still does.

### 8. Status page

The box panel on `/status` gains a "Video runs" block: the link form with an "analyse the picture" checkbox (admin),
and the queue: title or URL, state (queued, running with progress, done, failed with the error, cancelled), requested
time, a cancel button. Running sessions in the box panel say whether each is live or a video.

### 9. Pipeline page

The page today is one straight list of steps for the live stream. Its model (`web/lib/pipelines/types.ts`) cannot
show two inputs meeting or two scenarios, and reading the picture is folded into one line of "Name speakers".

- **Audit first.** Every step of `web/lib/pipelines/stream.ts` is checked against the code and corrected. Known gaps:
  no step for the picture read, for the text reader that decides which frames are worth a model call, for the caption
  naming call, for known voices, or for promo detection; the scheduler and slots are one sentence.
- **A graph, not a list.** A step gets an `id` and `after: string[]`, so a step can have two inputs and a step's
  output can feed two steps; and an optional `lane` (`audio`, `picture`, `names`). The layout places lanes side
  by side inside a band and draws every edge. Picture steps carry a note when they are optional.
- **Two scenarios** as tabs: "Live stream" and "Recorded video". They share the Fiber steps, defined once.
  - Live: plan and slots, then audio (capture, transcribe, separate speakers every 10 s, assign words) beside picture
    (capture frames, read text, caption naming call); they meet at "Name speakers" with transcript naming, known voices
    and promos as its inputs; settle after 90 s; push; Fiber.
  - Recorded: add a link, queue and slots, capture with metadata, transcribe, separate speakers once over the whole
    file, picture lane marked "only when image analysis is on", name with the description, settle once, push, store
    (with `videos`), then the shared Fiber steps with `video-v1`.
- The existing test that every Fiber table and column named on the page exists in `db/migrations` covers both.
- The monitor page's flow (`PipelineFlow.tsx`) is not rebuilt; its video stage's wording is updated if it is wrong.

### 10. Docs

`docs/how-it-works.md`, `stream/docs/how-it-works.md`, `stream/README.md`, `stream/deploy/README.md` and the usage
line of `fiber` are updated for video runs, `MAX_SLOTS=5` and the new plan and ingest fields.

## Constraints

- **Deploy order.** Fiber first (migration, plan with `videos`, ingest that accepts `kind`), then the box. An old
  box with a new Fiber ignores `videos`; a new box with an old Fiber would have its video sessions refused.
- The box's own `.env` may set `MAX_SLOTS`; the new default only applies where it is unset.
- Tests on this machine run under a memory cap and a timeout (an endless test crashed WSL twice).
- The box is reached by push-to-deploy; nothing here needs an SSH session.

## To measure on the box before calling it done

These cannot be settled from the code, and the design does not depend on their answer, only its limits do:

1. Whole-file diarization of a 2-hour recording: time, GPU memory, and whether live sessions keep up while it runs.
2. Five slots with a mix (say 2 live, 3 videos reading at full speed): live lag. A slot was sized as one live stream at
   real time; a video transcribes as fast as it downloads. If live streams fall behind, cap a video's read speed with
   the existing `max_speed` (one config value), before touching anything else.
3. Speaker quality on one known interview programme against yt-list's result for the same video.

## Left to the builder

- Size limit and exact excerpt rule for the naming input; the prompt's wording.
- How the tracker batches a whole-file `diar.turns`.
- The layout algorithm for lanes on the Pipeline page.
- Names of new columns and config keys where this document's are awkward in context.
- Whether `progress` is reported from the health events or the last segment's end.

## Open question

Every link is filed under one source, `youtube-links`, of the new kind `video`. The claims feed groups claims by
source kind. Proposal: a fifth group, "Videos", holding link runs, with each claim showing the video's channel as its
publisher (from `videos.channel`). The alternative is to file them under "Crypto", where the captions path's videos
land today because their channel sources are `rss`.

Asked on 2026-12-12; the user said to continue without choosing, so the plan builds the proposal ("Videos" group). It
is one entry in `GROUP_SQL` and one tab, cheap to change.

## Later

- Offer a speech-on channel's pending uploads through the same plan (the query `src/speech.ts` `applySync` runs
  today), then retire `speech/` and `/speech/sync`.
- Resume a stopped video from its offset (`start_at` exists).
