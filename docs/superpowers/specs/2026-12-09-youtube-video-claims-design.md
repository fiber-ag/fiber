# YouTube video claims: design

Date: 2026-12-09. Status: draft, awaiting approval.

## Intent

Fiber turns recorded YouTube videos into claims, starting with the Solana channel (https://www.youtube.com/@solana). For each video it extracts the speakers, the entities they talk about, and every claim, split into predictions, facts and opinions. Two views come out of it:

- **Speaker hit rate.** For each person, how many of their settled predictions came true.
- **Open predictions.** What each speaker predicted that has not settled yet, with its date and what would settle it.

Both views rest on two kinds of accuracy, and Fiber tracks both:

1. **Extraction accuracy.** Did Fiber get the speaker, the quote, the entities and the meaning right?
2. **Truth.** Did the prediction come true, and was the fact true when it was said?

## Goals

- Process the whole @solana catalog: 1,964 uploads (684 h) and 65 live replays (200 h), counted on 2026-12-09 with `yt-dlp --flat-playlist`. Start with a 50-video run, then decide on the rest.
- Pick up new uploads as they appear.
- Give every claim a kind (prediction, fact or opinion), and give every prediction and fact a truth verdict with cited evidence.
- Measure extraction accuracy on video transcripts with the existing review agent and a video eval set.
- Show a hit rate on each person's page and an open-predictions list.

## Non-goals

- GPU transcription for recorded videos (approach A below) is out of scope for now. It is the planned replacement once a GPU host is available, and the design keeps the transcript source swappable for it.
- Other channels. The same code should work for any channel, but only @solana is run and tuned.
- Changes to the live-stream path.

## Anti-goals

- **A real person's hit rate hurt by a Fiber mistake.** A wrong speaker or a misquote counted as a miss is worse than no hit rate. A claim counts toward a hit rate only when it passes review on every criterion and its speaker is a known person (see Hit rate).
- **An AI-written number.** Price verdicts come from code over CoinGecko data, as moves do today.
- **A truth verdict without evidence.** True or false needs a cited source. Otherwise the verdict is `unresolved`.
- **Hammering YouTube until the account or IP is banned.** A bot check stops the run (see Fetching).

## Constraints

- **No GPU on the Mac.** The speech service only runs usefully on a GPU host, so this design gets transcripts from YouTube captions.
- **YouTube blocks unauthenticated scripted access.** On 2026-12-09, three caption requests from the Mac returned `HTTP Error 429`, `Requested format is not available` and `Sign in to confirm you're not a bot`. Fetching uses cookies from a throwaway Google account, paced slowly. YouTube very likely blocks the AWS prod box harder, since it is a datacenter IP (a guess, not tested), so caption fetching runs on the Mac.
- **The existing accuracy rules still hold** (README "Accuracy rules", `docs/how-it-works.md` "The rules the design protects"). Quotes must appear verbatim in the source, labels come from closed lists, and moves read "move after" next to a benchmark.
- **Caption errors flow into grounding.** Quotes are checked against the caption text, not the audio. A misheard name in auto-captions makes a quote that is verbatim to the captions but wrong to the audio. The review agent cannot catch this, so the human-checked eval sample has to (see Extraction accuracy).

## Approaches

| | How | Trade-off |
|---|---|---|
| **A. Speech service in recorded-video mode** | yt-dlp downloads the audio once, then faster-whisper and pyannote run faster than real time into the same SQLite store, and then into `stream_sessions` and `stream_segments`. | Has speaker turns by voice, which panels need. Needs a GPU host, and that host must reach YouTube. |
| **B. YouTube captions** | yt-dlp fetches the caption track. Cues become segments with no speaker. | Runs on the Mac with no GPU. Has no voices, so a panel's speakers can't be told apart. Auto-captions mishear names. Needs cookies and pacing to get past the bot check. |
| C. Hosted transcription API with diarization | A vendor transcribes the audio. | No GPU, and has voices. Adds a paid vendor. Probably a few hundred dollars for the catalog (not priced). |

**Chosen.** A is the target. B is built now because there is no GPU to test A on. C was set aside. The design keeps B's output in A's shape (a `stream_sessions` row plus `stream_segments`), so A later replaces only the fetch step.

**Getting past the bot check.** Three options were considered: browser cookies from a throwaway account, a paid transcript API, or slow retries with no account. The choice is cookies from a throwaway account, paced slowly.

## Design

### Data shape

One new table is the work queue for videos. A video's transcript reuses the stream tables, so episodes, spans, speaker naming, `arguments`, `review` and `resolve` run with only small changes.

```sql
create table videos (
  video_id     text primary key,
  source_id    text not null references sources,
  title        text not null,
  published_at timestamptz,            -- upload time; the clock for said_at
  duration_s   int,
  live_replay  boolean not null default false,
  status       text not null default 'pending'
               check (status in ('pending', 'fetched', 'no_captions', 'blocked', 'error')),
  attempts     int not null default 0,
  error        text,
  session_id   uuid references stream_sessions,
  listed_at    timestamptz not null default now()
);
```

A fetched video becomes one `stream_sessions` row with these values:

- `video_id` set to the video's id.
- `started_at` set to `published_at`.
- `status` set to `stopped`, so `FINAL_SQL` treats it as final at once.
- `asr_model` set to `youtube-captions:manual` or `youtube-captions:auto`.

Its caption cues become `stream_segments`, with `speaker` null and `seq` set to the cue's order. Each span is timed as `published_at + t0`.

**Upload time is not when the words were said.** A Breakpoint talk can be uploaded days after it was given, so `said_at` is late by that gap. This is acceptable for predictions, which are dated in months. Moves on video claims would be misleading, so video claims get no `claim_moves` in this design (my call).

Claims get a kind:

```sql
alter table claims add column kind text check (kind in ('prediction', 'fact', 'opinion'));
-- prediction ⇔ prediction is not null; enforced for new rows
```

Truth verdicts go in an append-only table. The latest row per claim is the current verdict.

```sql
create table claim_verdicts (
  id             bigserial primary key,
  claim_id       bigint not null references claims on delete cascade,
  verdict        text not null check (verdict in ('true', 'false', 'unresolved')),
  method         text not null check (method in ('price', 'agent', 'human')),
  evidence_url   text,
  evidence_quote text,
  reason         text not null,
  call_id        bigint references llm_calls,
  checked_at     timestamptz not null default now(),
  check (verdict = 'unresolved' or method <> 'agent' or (evidence_url is not null and evidence_quote is not null))
);
```

### Listing and fetching (`pnpm fiber videos ...`)

- **`videos list <channel-url>`** lists the `/videos` and `/streams` tabs with `yt-dlp --flat-playlist` and upserts into `videos`. It is idempotent. New uploads come from running it on a schedule, or from the existing `solana-foundation-yt` RSS source.
- **`videos fetch --limit N`** works through `pending` rows, oldest first unless a list of ids is given. For each video:
  - It fetches the English caption track as json3, preferring manual captions over auto ones.
  - It merges the rolling auto-caption cues into segments of about one sentence, while keeping cue times.
  - It writes the session and its segments in one transaction and sets `fetched`.
  - A video without English captions becomes `no_captions` and waits for approach A.
- **Pacing.** It waits a random 10 to 20 seconds between videos. A bot check or a 429 response sets that video to `blocked` and stops the run with a clear message. It does not retry in a loop. Other errors set `error`, count an attempt, and give up after 3 attempts.
- **Cookies.** The cookies come from a Netscape `cookies.txt` file at the path in `FIBER_YT_COOKIES`, exported from the throwaway account. The file lives outside the repo and is never committed. A file was chosen over `--cookies-from-browser` so that yt-dlp never reads the user's own browser profile.

**Avoid duplicate claims.** The `solana-foundation-yt` RSS items, which carry only the title and description, must stop producing article episodes once videos are processed. Otherwise the same talk gets claims from its description too. The builder picks the mechanism.

### Speakers

Captions have no voices, so every span has a null `voice_label`. Speakers are found in two ways:

- **From the title.** Most @solana titles follow `<Talk> - <Name> (<Org>)` (for example "Superintelligence Has a Liquidity Problem - Greg Osuri (Akash)"). A title that names exactly one person is treated as a single-speaker talk. That person is offered to the extractor as the likely speaker and resolved against entities through the existing person-match path, which creates the person if needed.
- **From the transcript.** The existing speaker naming runs as it does for streams. Its rule stays: the evidence must be a verbatim line that contains the name.

If neither way gives a speaker for a claim, the claim's speaker stays unknown. Panels, webinars and multi-speaker replays mostly end up here until approach A adds voices. Their claims are stored and shown, but they don't count toward any hit rate.

Each claim records whether its speaker came from the title or from the transcript (on the `voices` edge's `meta`), so a hit rate can be traced back.

**Who decides the speaker (my call).** The model names a speaker for each piece of evidence, as it does now. Code doesn't trust that name for the hit rate. A claim's speaker counts only when both of these hold:

- The evidence's `attribution` is `primary`. `insertClaim` today adds a `voices` edge for every speaker named in the evidence, including people the speaker was only reporting on ("Anatoly said X"). Those reported edges must not count.
- The named person is either the title's single speaker or a voice that speaker naming identified from a verbatim transcript line.

Code never stamps the title person onto every span, because host intros and audience questions would then be credited to the speaker.

### Extraction

The video episode runs through the `arguments` agent with a new stream prompt version. It differs from the current stream prompt in four ways:

- It files opinions. The current prompt leaves out "opinions about a field rather than a measure". The new one keeps them as `kind = opinion`.
- It sets `kind` on every claim.
- It takes the title's likely speaker as context.
- It is told the transcript is auto-captions without voices, so a speaker change mid-span is possible.

Everything after that is unchanged: grounding, merge checks, tradable-stance rules and `resolve` dedup.

### Extraction accuracy

- **The review agent runs on every video extraction call.** Its verdicts on grounded, faithful, entities, target, no_outlet and prediction stay in `llm_calls.output`, as they do now. Add a `speaker` criterion: the named speaker is supported by the title or the transcript. Also add a `kind` criterion.
- **A video eval set** goes in `eval/sets/arguments-video.json`. It holds 10 videos from the 50-video run, checked by a person through the existing `review-set` flow. The person checks the quotes against the audio as well, which is the only check on caption errors. Prompt changes for videos are scored on this set and stored in `eval_runs`.
- **Each run reports these numbers:** the share of videos fetched or blocked, claims per hour of video, the review pass rate per criterion, the share of claims with a known speaker, and the cost per hour of video.

### Truth verdicts (`pnpm fiber verdicts`)

A loop picks the video claims that are due. Claims from other sources are not checked in this design.

- **A prediction is due** once its `target_time` has passed and it has no verdict yet. The back catalog makes many 2022 to 2024 predictions due at once.
- **A fact is due** once, after extraction. It is judged as of when it was said, not as of today. Only facts that passed review and have a known speaker are checked (my call), and the verdict loop takes a `--limit` so cost stays capped. The 50-video run reports the cost of verdicts separately from the cost of extraction.
- **Opinions and predictions without a `target_time`** are never due.

How a due claim gets its verdict:

- **Price predictions** are settled by code from CoinGecko daily data, through the existing cached market data. The rule is "by", not "at" (my call), because speakers say "SOL reaches $500 by 2025". An `up` threshold is true if any daily high from `said_at` through `target_time` reaches it. A `down` threshold is true if any daily low does. Otherwise it is false once `target_time` has passed. Missing data gives `unresolved`. The rule lives in one pure function with a test.
- **Event predictions and facts** go to a new `verdict` agent with the existing web, Wikipedia, article-text and SEC EDGAR tools. It returns true, false or unresolved, with a URL and a quote. Code fetches that page and checks that the quote appears in it, normalized the same way as `isGrounded`. If the quote is not found, the verdict is stored as `unresolved`. The agent is told to answer unresolved when in doubt, since a wrong verdict costs more than no verdict.
- **A person can override any verdict** (`method = human`).

### Hit rate and open predictions

A prediction counts toward a person's hit rate only when all of these hold:

- The claim is `live` or `merged` (not `retracted`), has `kind = prediction`, and its latest verdict is `true` or `false`.
- The person is the claim's speaker through the `voices` edge.
- The claim passed the latest review on every criterion (`passes()` in `src/pipeline/review.ts`).
- The claim came from a video episode. This was decided in conversation: hit rates cover video predictions only for now. Article and live-stream predictions get no `kind`, no verdicts and no hit rate yet. Extending to every source is planned later, and it would need verdicts and a review rerun on those claims.

**Linking reviews to claims (my call).** Today review verdicts sit in `llm_calls.output`, keyed by the draft claim's key, and claims don't store that key. Add `claims.draft_key`, set by `insertClaim`. A claim's review is then the latest review call on its `call_id` (highest prompt version, then latest), matched by `draft_key`. Each 90-second window's call has its own review, and that's fine because each claim has exactly one `call_id`.

When `resolve` merges a video claim into another source's claim, the speaker's own claim row still exists, linked by a `same_as` or `re_report_of` edge. The hit rate counts that row, with its own review and verdict, as long as it is not `retracted`. A person overriding a review is out of scope.

Hit rate = true / (true + false), always shown with its count. Below 5 settled predictions, only the count is shown. Unresolved and still-open predictions are shown as counts next to it.

Pages:

- **`/people/[id]`** gets a "Video predictions" section with the hit rate and the person's video predictions, grouped as settled, open and unresolved. The section is labelled so it's clear the rate covers videos only.
- **A new `/predictions` page** lists open predictions with these columns: speaker, statement, quote, a video link at the quote's timestamp (`&t=`), `target_time` (sorted soonest first) and `resolves_if`. Predictions without a date come last.

Claims whose speaker is unknown appear in `/predictions` as "speaker unknown". They don't count toward anyone's hit rate.

### Rollout

1. **The 50-video run.** 30 videos from Breakpoint 2022 and 2023, so that verdicts exist, and 20 from 2025 and 2026. Then report the run numbers above plus the spread of verdicts.
2. **Go or no-go** on the full catalog, decided with the user from those numbers.
3. **The full catalog** in batches, which can resume because of the `videos.status` queue. At 10 to 20 seconds per video, listing and fetching takes about 5 to 11 hours of wall time, not counting extraction.

### Later: approach A

The speech service gets a recorded-video session mode that writes segments with voices. A video moved to A gets a new session (`asr_model` set to the whisper model). Its episode is rebuilt from the new segments and argued again, and the old claims are retracted the way a new prompt version retracts them today. The builder of A will need to decide how verdicts and reviews carry over. That is out of scope here.

## Decided in conversation

- Both kinds of accuracy are tracked: extraction accuracy, and whether claims came true.
- The outputs are a speaker hit rate and an open-predictions list.
- The whole catalog is in scope, starting with 50 videos.
- A is the target transcript source. B is built now because the Mac has no GPU.
- Cookies come from a throwaway account, and fetching is paced slowly.
- Hit rates and verdicts cover video claims only for now. Every source comes later.

## My calls (correct any of these)

- Opinions are stored, but never get a verdict and never count toward a hit rate.
- Facts get a verdict, judged as of when they were said. They show on the claim but don't count toward the hit rate, which covers predictions only.
- Only claims that pass every review criterion and have a known speaker count toward a hit rate.
- A hit rate is shown only from 5 settled predictions.
- Video claims get no price moves, because upload time is not speaking time.
- The cookies come from a file, not from the browser.
- The 50-video sample is split 30 old and 20 recent.

## Left to the builder

- How caption cues are merged into segments.
- Exact prompt wording.
- Whether `episodes.kind` gets a `video` value or stays `stream`.
- How RSS article episodes are suppressed for processed videos.
- How the title is parsed.
- Page layout.
- The cadence of the verdict loop.
