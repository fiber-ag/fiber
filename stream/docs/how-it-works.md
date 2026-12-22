# How yt-stream works: data in, data out

Date: 2026-12-06. Describes `main` at `c66ca76`. Every number below is a default read from the code, and every one is a
per-session setting unless marked fixed. Where the code differs from the original design spec
(`docs/superpowers/specs/2026-09-23-live-stream-ingestor-design.md`), this document follows the code.

The aim is that nothing is a black box: for each stage, what goes in (how much, how often), what it adds, what comes out,
and where that output is stored so it can be audited.

## 1. The whole system on one page

```mermaid
flowchart LR
  YT["YouTube<br/>live or recording"] -->|"audio only<br/>16 kHz mono PCM"| SRC

  subgraph SPEECH["speech service (Python, GPU, no LLM)"]
    SRC["Source<br/>0.5 s frames"] --> CHK["Chunker<br/>cut at silence, 5 to 15 s"]
    CHK --> ASR["Whisper large-v2<br/>words + times + confidence"]
    SRC --> RING["Ring buffer<br/>last 60 s"]
    RING -->|"every 10 s"| DIAR["pyannote<br/>who speaks when, in 60 s"]
    DIAR --> REG["Speaker registry<br/>voiceprint match, merges every 120 s"]
    SRC --> REC[("audio.raw<br/>events.jsonl")]
  end

  ASR -->|"asr.segment"| WS
  REG -->|"diar.turns, speaker.new,<br/>speaker.merged"| WS
  ASR -->|"health"| WS

  subgraph BACKEND["backend (TypeScript)"]
    WS["Event intake<br/>every event stored raw"] --> ASSIGN["Word to speaker<br/>max time overlap"]
    ASSIGN --> SEG[("segments")]
    SEG -->|"every 30 s of stream"| EXT["Claim extraction<br/>LLM call 1"]
    SEG -->|"every 60 s of stream"| NAME["Speaker naming<br/>LLM call 2"]
    EXT --> CHECK1["Evidence check<br/>exact quote"]
    NAME --> CHECK2["Judge<br/>quote, floor, name in quote"]
    CHECK1 --> CLAIMS[("claims")]
    CHECK2 --> SPK[("speakers,<br/>name_proposals")]
    EXT --> CALLS[("llm_calls")]
    NAME --> CALLS
  end

  EXT <-->|"Anthropic wire"| PROXY["llm-proxy<br/>claude -p, sonnet"]
  NAME <--> PROXY

  BACKEND -->|"SSE"| FE["Dashboard<br/>video embed, transcript,<br/>speakers, claims, audit drawer"]
  YT -.->|"YouTube embed<br/>(not our audio)"| FE
```

Three facts to hold on to:

- **Audio is what is transcribed.** The video in the dashboard is YouTube's own embed. The picture is read only for on-screen name captions (section 9), and for a recorded video only when the run asks for it (section 12).
- **Two LLM calls exist, and only two:** claim extraction and speaker naming. Transcription and speaker separation are
  local models on the GPU, not LLMs.
- **One clock.** Every artifact carries `t`, seconds since the first audio sample of the session. That is how a claim joins
  back to its transcript line, the diarization window that labelled it, and the call that produced it.

## 2. Timing: what runs when, over which data

All intervals are on **stream time** (seconds of audio read), not wall time. A replay at 10x makes the same calls as a
live run, just sooner. A live stream is read from the start of the broadcast at full speed until it catches up, then in
real time (`speech/src/speech/source.py`), so a session started two hours into a broadcast first works through the two
hours already aired, and the LLM loops queue one run per boundary for all of it.

The chart shows the first two minutes of a session. A bar is the span of audio or transcript a run reads. The run happens
at the bar's right end.

```mermaid
gantt
  title First 120 s of stream time: the data each run reads
  dateFormat X
  axisFormat %M:%S

  section ASR (per chunk)
  chunk 1                    :a1, 0, 7
  chunk 2                    :a2, 7, 19
  chunk 3                    :a3, 19, 26
  chunk 4                    :a4, 26, 41
  then one every 5 to 15 s   :a5, 41, 120

  section Diarization (every 10 s, last 60 s)
  run at 10 s reads 0 to 10     :d1, 0, 10
  run at 20 s reads 0 to 20     :d2, 0, 20
  run at 60 s reads 0 to 60     :d6, 0, 60
  run at 70 s reads 10 to 70    :d7, 10, 70
  run at 120 s reads 60 to 120  :d12, 60, 120
  merge pass at 120 s           :m1, 119, 120

  section Extraction (every 30 s)
  run at 30 s, new lines        :e1, 0, 30
  run at 60 s, context          :e2c, 0, 30
  run at 60 s, new lines        :crit, e2, 30, 60
  run at 90 s, context          :e3c, 0, 60
  run at 90 s, new lines        :crit, e3, 60, 90

  section Naming (every 60 s, last 180 s)
  run at 60 s reads 0 to 60     :n1, 0, 60
  run at 120 s reads 0 to 120   :n2, 0, 120
```

### Cadence table

| Process | Triggered by | Runs every | Reads | Produces | Stored in |
| --- | --- | --- | --- | --- | --- |
| Source | ffmpeg output | continuously | YouTube audio | 0.5 s PCM frames (8,000 samples, fixed) | `data/<id>/audio.raw` |
| ASR | chunker cut | 5 to 15 s of audio | one chunk, decoded alone | words with `t0, t1, p` | `segments` |
| Health | each ASR chunk | 5 to 15 s | timers | `lag_s`, `gpu_ms_asr`, `gpu_ms_diar`, `buffer_s` | SSE only |
| Diarization | stream time | 10 s (`diar_step_s`) | last 60 s (`diar_window_s`) | turns with global ids, score matrix | `diar_windows`, `turns` |
| Registry merge | stream time | 120 s (`merge_every_s`) | all speaker centroids | `speaker.merged`, `speaker.voices` | `speakers.merged_into`, `speakers.voice` |
| Word assignment | each segment, each diar window | on event | words + current turns | `speaker_id` per word | `segments.words` |
| Extraction (LLM) | segment passing a 30 s boundary | 30 s (`extract_interval_s`) | new lines since last success (max 120 s) + 60 s context + 20 prior claims | claims | `llm_calls`, `claims` |
| Naming (LLM) | segment passing a 60 s boundary | 60 s (`name_interval_s`) | last 180 s of lines + roster | name proposals | `llm_calls`, `name_proposals`, `speakers` |

## 3. Speech service, stage by stage

### 3.1 Audio in

| | |
| --- | --- |
| Input | A YouTube URL. `yt-dlp` fetches, `ffmpeg -vn` decodes and drops the video track. |
| Output | 16 kHz mono signed 16-bit PCM in 0.5 s frames. |
| Adds | The clock: `t` = frames delivered x 0.5 s. A dropped connection re-reads from the top and skips what was already delivered, so `t` never jumps or repeats. |
| Stored | Every frame appended to `audio.raw`. This is what makes replay possible. |

### 3.2 ASR: chunking and Whisper

```mermaid
flowchart LR
  F["0.5 s frames"] --> B{"buffer length"}
  B -->|">= 15 s"| CUT["cut now"]
  B -->|">= 5 s and last 0.5 s silent<br/>(RMS < 0.01)"| CUT
  B -->|"otherwise"| F
  CUT --> S{"all silent?"}
  S -->|"yes"| DROP["dropped<br/>(Whisper invents text on silence)"]
  S -->|"no"| W["faster-whisper large-v2<br/>beam 5, VAD on, language en,<br/>no previous-text conditioning"]
  W --> SEG["asr.segment"]
```

| | |
| --- | --- |
| Input | One chunk of 5 to 15 s of audio (`chunk_min_s`, `chunk_max_s`, `silence_s` 0.5). Each chunk is decoded alone: no text from earlier chunks is fed in. |
| Output | `asr.segment { t0, t1, text, words: [{ w, t0, t1, p }] }`. `p` is Whisper's word probability. |
| Adds | Words and their times on the session clock (chunk offset + chunk-relative time). |
| Not done | No forced alignment, no punctuation model, no speaker. |

### 3.3 Diarization: who speaks when

Every 10 s of stream time, the last 60 s of audio goes through pyannote's diarization pipeline
(`pyannote/speaker-diarization-community-1`). pyannote's own clustering finds the speakers **inside that window** (local
labels like `SPEAKER_00`). The registry then links local labels to session-wide ids (`S1`, `S2`, ...).

```mermaid
flowchart TB
  W["Last 60 s of audio"] --> P["pyannote pipeline"]
  P --> L["Local speakers in this window<br/>each: turns + one voiceprint (embedding)"]
  L --> U{"speech >= 1.5 s<br/>and voiceprint valid?"}
  U -->|"no"| SKIP["skipped: turns get no id<br/>(recorded in matches with speaker_id null)"]
  U -->|"yes"| COS["cosine similarity against<br/>every registry centroid"]
  COS --> PAIR["pairs >= 0.6, best first,<br/>one local per global id"]
  PAIR -->|"matched"| OLD["reuse id, fold voiceprint<br/>into centroid (running mean)"]
  PAIR -->|"no match"| NEW["new id S(n+1)<br/>emit speaker.new"]
  OLD --> T["diar.turns: window, turns with global ids,<br/>matches with full score matrix"]
  NEW --> T

  M["every 120 s"] --> MM{"any two centroids<br/>>= 0.75 alike?"}
  MM -->|"yes"| MRG["fold the newer into the older<br/>emit speaker.merged, repeat"]
```

| | |
| --- | --- |
| Input | The last 60 s of audio, every 10 s. So each instant is examined by up to 6 windows. |
| Output | `diar.turns { window, turns: [{ t0, t1, speaker_id }], matches: [{ local, speech_s, speaker_id, scores, new }], gpu_ms }`, plus `speaker.new` and `speaker.merged`. |
| Adds | Speaker ids on time ranges. The score matrix is the audit trail for every label. |
| Thresholds | `match_threshold` 0.6, `merge_threshold` 0.75, `min_speech_s` 1.5. |
| Known weakness | One local speaker per global id per window: if pyannote splits one voice into two locals, the weaker one becomes a new speaker even when it scores above 0.6 (S12/S13 in the phase 2 walk). Overlapping speech is flattened, so every word has one speaker. |

### 3.4 Events sent to the backend

| Event | When | Payload |
| --- | --- | --- |
| `session.started` | once | `started_at` (UTC), source, models, config |
| `asr.segment` | each non-silent chunk | `t0, t1, text, words[]` |
| `health` | each chunk | `t, lag_s, gpu_ms_asr, gpu_ms_diar, buffer_s` |
| `diar.turns` | every 10 s | `window, turns[], matches[], gpu_ms` |
| `speaker.new` | registry creates an id | `speaker_id, first_seen_t` |
| `speaker.merged` | merge pass folds one | `speaker_id, into, score` |
| `speaker.voices` | after each merge pass | `voices: [{ speaker_id, n, embedding }]`: every current speaker's voiceprint |
| `session.ended` | last | `reason: stopped / source_ended / error, message` |

## 4. Backend: from events to lines

```mermaid
sequenceDiagram
  participant S as speech
  participant B as backend
  participant DB as Postgres
  participant UI as dashboard (SSE)

  S->>B: asr.segment (words, no speakers)
  B->>DB: events (raw copy)
  B->>B: assign each word the turn with most overlap (current timeline)
  B->>DB: segments (words with speaker_id, may be null)
  B->>UI: segment
  B->>B: advance extraction and naming loops to segment.t1

  S->>B: diar.turns (window 60 s)
  B->>DB: diarization window + turns + matches
  B->>B: timeline: newest window wins for its range
  B->>DB: re-assign every segment the window touches
  B->>UI: segment.updated (only where a speaker changed)
  B->>UI: speaker (talk time, first/last seen)

  S->>B: speaker.merged S7 into S2
  B->>DB: S7.merged_into = S2, S2 keeps the more confident name
  B->>UI: speaker
```

### 4.1 When is a word's speaker final?

A word arrives from ASR before the diarization window that covers its end has run, so its first label can be `null` or
provisional. Every new window re-labels the words it covers. The timeline keeps the 12 most recent windows; for any instant,
the window with the latest start that covers it wins. With a 10 s step and 60 s window, an instant gets its final verdict
from the window in which it sits in the first 10 s, which is about **50 to 60 s after it was spoken**. The dashboard shows
each relabel as a flash.

### 4.2 Lines: the unit the LLMs see

Segments are turned into **lines**: one line per run of consecutive words by the same speaker. A word with no speaker takes
its previous neighbour's (or the first labelled one when it leads), so a filler word never splits a sentence. A line is
rendered as:

```
[mm:ss S3] text              before a name is known
[mm:ss S3 Jane Doe] text     after (extraction only; naming shows ids only)
[mm:ss --] text              no speaker at all
```

`mm:ss` is the line's start on the stream clock. The quote check (5.3) attributes a claim to the line its quote starts in.

## 5. LLM call 1: claim extraction

```mermaid
flowchart TB
  TICK["segment passes a 30 s boundary<br/>run queued for upTo = boundary"] --> LOAD["load segments ending by upTo<br/>build lines, labels as of now"]
  LOAD --> WIN{"any lines after the cursor?"}
  WIN -->|"no"| STOP["no call"]
  WIN -->|"yes"| BUILD["fresh = lines after max(cursor, last - 120 s)<br/>context = 60 s of lines before that<br/>prior = latest 20 claims<br/>names = current speaker names"]
  BUILD --> CALL["sonnet, prompt extract/v2<br/>system = prompt + JSON schema<br/>user = rendered window"]
  CALL --> PARSE{"answer matches schema?"}
  PARSE -->|"no, attempt 1"| RETRY["attempt 2: same input + bad answer + what was wrong"]
  RETRY --> PARSE
  PARSE -->|"no, attempt 2"| FAIL["call stored with error, no claims<br/>cursor stays: next window covers these lines"]
  PARSE -->|"yes"| EACH["for each claim"]
  EACH --> DUP{"same claim text or same quote<br/>as one of the 20 prior?"}
  DUP -->|"yes"| D["status duplicate"]
  DUP -->|"no"| Q{"quote found word for word<br/>(whitespace forgiven) in context + fresh?"}
  Q -->|"yes"| OK["status ok<br/>speaker, t0, t1 taken from the line<br/>(the model never chooses who spoke)"]
  Q -->|"no"| UNV["status unverified<br/>speaker and time null"]
  OK --> SAVE["claims stored, cursor = window end<br/>SSE: call, claims.new"]
  UNV --> SAVE
  D --> SAVE
```

### Input

| Part | Duration / size | Content |
| --- | --- | --- |
| System prompt | fixed | `backend/src/agents/prompts/extract/v2.md` + the output JSON schema |
| `## already extracted` | last 20 claims (`dedupe_n`) | one `- claim` line each, any time back |
| `## context` | 60 s before the fresh part (`context_tail_s`) | rendered lines, for reference only |
| `## new lines` | everything since the last successful call, normally about 30 s, capped at 120 s (`extract_max_s`) | rendered lines; the only part claims may come from |

Example of the user message as sent:

```
## already extracted
- The Federal Reserve is expected to cut rates in December.

## context (already handled, for reference only)
[04:12 S2 Henrietta Trace] I think the market is underpricing a pause in January.
[04:31 S1] Let's get to the earnings.

## new lines (extract from these)
[04:35 S1] Nvidia reports after the bell and the bar is high.
[04:41 S4] data center revenue more than doubled last quarter and we expect another beat
```

### Output (model)

```json
{ "claims": [ { "claim": "Nvidia's data centre revenue more than doubled last quarter.",
                "topics": ["nvidia", "earnings"], "polarity": "bullish",
                "quote": "data center revenue more than doubled last quarter" } ] }
```

### Output (after the evidence check, stored)

| Field | Source |
| --- | --- |
| `claim`, `topics`, `polarity`, `quote` | the model |
| `speaker_id`, `t0`, `t1` | the line the quote is found in (null when not found) |
| `quote_verified`, `status` (`ok` / `unverified` / `duplicate`) | the check |
| `call_id` | the `llm_calls` row: full input, raw output, parse result, tokens, cost, latency |

Notes:

- The cursor moves only when a call succeeds, so a proxy outage loses nothing; the next window is longer (up to 120 s).
- The claim's speaker is fixed at extraction. A later diarization relabel of that line does not change the claim; a later
  **name** does show up, because names are resolved through the speaker at display time.
- Transport: one retry after 2 s if the proxy is unreachable; 300 s timeout. Every attempt is its own `llm_calls` row.
- Measured: 18 to 20 calls per 10 min, mean 7 to 10 s, max 29 s, about 0.5 to 0.7 USD per 10 min (subscription rail,
  counterfactual price).

## 6. LLM call 2: speaker naming

```mermaid
flowchart TB
  TICK["segment passes a 60 s boundary"] --> LOAD["lines of the last 180 s up to the latest segment<br/>labels resolved through merges"]
  LOAD --> NEED{"anyone speaking here with no name,<br/>or a name under 0.7?"}
  NEED -->|"no"| STOP["no call"]
  NEED -->|"yes"| SAME{"same window end as the<br/>last answered call?"}
  SAME -->|"yes"| STOP
  SAME -->|"no"| CALL["sonnet, prompt name/v1<br/>user = roster + transcript"]
  CALL --> J["judge each proposal, in order"]
  J --> J1{"speaker speaks in the window?"}
  J1 -->|"no"| R["rejected, reason stored"]
  J1 -->|"yes"| J2{"quote word for word in the window?"}
  J2 -->|"no"| R
  J2 -->|"yes"| J3{"confidence >= 0.7?"}
  J3 -->|"no"| R
  J3 -->|"yes"| J4{"a 2+ letter word of the name<br/>appears in the quote?"}
  J4 -->|"no"| R
  J4 -->|"yes"| J5{"beats the confidence<br/>the speaker already holds?"}
  J5 -->|"no"| R
  J5 -->|"yes"| A["accepted: speakers.name, role,<br/>confidence, quote, call id<br/>SSE: speaker (every line and claim of<br/>that speaker shows the name)"]
```

### Input

| Part | Duration / size | Content |
| --- | --- | --- |
| System prompt | fixed | `backend/src/agents/prompts/name/v1.md` + JSON schema. Lists what counts as evidence (self-introduction, introduction then answer, addressed then answers, thank-you naming the one just speaking) and what does not (a name only mentioned, a guess, world knowledge). |
| `## speakers` | everyone who speaks in the window | `S2: Henrietta Trace, guest (confidence 0.92)` or `S3: (unnamed)` |
| `## transcript` | last 180 s (`name_window_s`) | rendered lines with ids only, no names |

### Output (model)

```json
{ "proposals": [ { "speaker_id": "S4", "name": "Cathie Wood", "role": "guest, CEO of Ark Invest",
                   "confidence": 0.93, "quote": "joining us now is Cathie Wood of Ark Invest" } ] }
```

### Output (after the judge, stored)

Every proposal goes to `name_proposals` with `status` and `reason`, accepted or not. An accepted one also writes the
speaker row. On a merge, the survivor keeps whichever name is more confident.

Notes:

- The quote may sit on **anyone's** line (a host introduces a guest), so nothing ties the quote's line to the named
  speaker beyond the model's reading and "the speaker speaks somewhere in the window".
- No final run on stop.
- Measured live: 11 calls per 11 min, mean 7.5 s, 0.26 USD. A speaker who is never introduced costs one call a minute
  while they keep talking.

## 7. What is stored, and where to audit each output

```mermaid
erDiagram
  sessions ||--o{ events : "raw feed, every event"
  sessions ||--o{ segments : "words with speaker_id"
  sessions ||--o{ diar_windows : "window, matches (score matrix)"
  diar_windows ||--o{ turns : "turns of the window"
  sessions ||--o{ speakers : "id, talk time, merged_into, name"
  sessions ||--o{ llm_calls : "input, output, parsed, tokens, cost, latency, error"
  llm_calls ||--o{ claims : "claim, quote, verified, status, speaker, t0, t1"
  llm_calls ||--o{ name_proposals : "proposal, verdict, reason"
  speakers }o--o| llm_calls : "name_call_id"
```

| You see | To know why, open | It shows |
| --- | --- | --- |
| A transcript word | the speaker drawer | the windows and cosine scores that put that id there |
| A speaker id | the speaker drawer | first/last seen, merges, scores against every other speaker |
| A name | the speaker drawer, then the call | the quote, confidence, the full naming call, rejected proposals |
| A claim | the claim drawer | the window with the quote highlighted, prompt version, raw answer, prior claims given as context |
| A gap | `events`, `health` | whether speech sent nothing (silence, outage) or a loop failed |

Replay (`POST /sessions/:id/replay`) runs a stored `audio.raw` again with changed settings, and the compare page lines up
two sessions by `t`. The models are not deterministic, so two runs with the same settings also differ.

## 8. Quality: what is checked, what is not

```mermaid
flowchart LR
  subgraph CHECKED["Checked by code on every output"]
    C1["claim quote is in the transcript<br/>and its speaker comes from that line"]
    C2["name quote is in the transcript,<br/>contains the name, confidence >= 0.7"]
    C3["every call, proposal and score stored"]
  end
  subgraph UNCHECKED["Not measured anywhere"]
    U1["ASR word accuracy"]
    U2["diarization accuracy:<br/>is S3 really one person, all of them?"]
    U3["is the claim true, well chosen,<br/>complete?"]
    U4["is the name the right person?"]
  end
```

The exact-quote check proves a claim was **said in the transcript by the speaker id on that line**. It inherits every
upstream error: a misheard word changes the claim, and a wrong diarization label gives the claim, and the name, to the
wrong person. Diarization is the least measured layer and the one both LLM outputs depend on for "who".

Evidence so far is spot checks from walks (`docs/phases/`): 26/26 and 38/38 claims verified; names right where checked,
with two weak ones ("Ben" 0.75, "Emery" 0.80) accepted on being addressed mid-answer. There is no labelled data, so
there is no accuracy number for any stage.

## 9. Speaker names from the video (phase 6)

Built 2026-12-07; the design is `docs/superpowers/specs/2026-12-07-caption-names-design.md` and the notes from the box
are `docs/phases/phase-06-captions.md`. A caption name outranks a transcript name.

```mermaid
flowchart TB
  V["second yt-dlp read, video only, from the stream's start<br/>(same clock as the audio)"] -->|"1 frame a second"| CROP["crop 0.55 to 0.875 of the height<br/>(above the ticker)"]
  CROP --> OCR["local OCR (RapidOCR, GPU 0.13 s / CPU 0.7 s)"]
  OCR --> CHG{"words changed since the last sent crop?<br/>(Jaccard < 0.5)"}
  CHG -->|"no"| DROP1["not sent"]
  CHG -->|"yes"| EV["caption.frame { t, ocr_text, jpeg }"]
  EV --> VIS["vision model, caption/v1 on sonnet:<br/>person / headline / promo / other / none"]
  VIS --> SPAN["caption span: same person name, first to next change"]
  SPAN --> SET{"a diarization window starts<br/>after the span ends?"}
  SET -->|"not yet"| WAIT["wait"]
  SET -->|"yes"| DOM{"one speaker id >= 70% of<br/>>= 3 s of labelled speech?"}
  DOM -->|"no"| REJ["rejected span, reason stored<br/>(e.g. host asking under the guest's caption)"]
  DOM -->|"yes"| PREC{"precedence: caption beats transcript;<br/>higher share beats a weaker caption"}
  PREC --> NAME["speakers.name, name_source = caption<br/>SSE: speaker; drawer shows the crop"]
```

| | |
| --- | --- |
| Input | The video beside the audio; per sent crop one vision call (about 6 s). |
| Output | `caption_frames` (crop + OCR text), `caption_readings` (what the model read), `caption_spans` (every judged span, accepted or with a reason), and the speaker's caption name. |
| Cost | A crop is sent only when its words change: about 3 a minute on talk, more on promo reels. |
| Video at the live edge | A live-edge session reads its video as a second read of the stream, begun a little after the audio's. Both manifests date their segments, so each picture's stream time is the audio's at the same broadcast time (`edge_start`, `_edge_video` in `speech/source.py`). A video read that ends is read again; a manifest without dates gives no captions, and the log says so. |
| Known limits | One crop layout for every channel. Anchors are rarely captioned and still rely on transcript naming. A caption name on two unmerged speakers (a split voice) is kept as is. Diarization accuracy is still unmeasured. |

## 10. Voiceprints: a voice known from an earlier session

The box decides what a voice is called; Fiber decides which person that is and remembers the person's voice.

| | |
| --- | --- |
| Box, speech | After each diarization window (every 10 s) the registry sends `speaker.voices`: the centroid and `n` (the number of windows it averages) of each speaker whose voiceprint changed. |
| Box, worker | Stores the voiceprint on the speaker (`speakers.voice`, `voice_n`); the event log keeps only `speaker_id` and `n`. The pusher adds a voiceprint to a batch when its `n` has changed since Fiber last took it. |
| Box, known voices | When a session's first voiceprint arrives the worker asks Fiber for the people it knows (`GET /api/box/voices`: name, role, voiceprint; one per person). Each changed voiceprint heard over 3 windows or more is compared with them (`ingest/voice-matcher.ts`): a best match of 0.75 or more that leads the next person by 0.05 names the speaker (`name_source = 'voiceprint'`), so a returning host has a name about 30 s after first speaking. Order of trust: caption, then known voice, then transcript. A failed load is retried after 5 minutes. |
| Fiber | `session_voices` holds one voiceprint per label. `matchVoices` names a voice the box left unnamed when it clearly matches a person's voiceprint from another session, with the role that person last held. `storeVoiceprints` keeps a voiceprint for each person named from a caption or by a human, and removes one whose voice is no longer that person's. A transcript name stores none and makes no new person: it is spelt as heard and can sit on the wrong voice. |
| Role | A caption's title line (role and organisation, such as "Asset Manager, JP Morgan") is stored as the speaker's `role` and pushed with the name. A later caption that shows the title completes a name first seen without one. |
| Caption picture | A live read takes the whole 720p picture; the caption feed cuts the caption region from it for the reader and sends the whole picture with a changed crop (`frame_b64`). The worker keeps it (`caption_frames.frame`) only for a crop that shows a person's name. For a speaker named from a caption the pusher sends that picture (`captions[]`, base64 JPEG; the crop when no whole picture was kept, as in a replay), once per speaker and frame. Fiber keeps one per speaker in `speaker_captions` and the streams page shows it as the proof of the name. |
| Promos | Promos and idents air word for word, again and again. The settler hashes every run of 8 words in a settled turn (`pipeline/promos.ts`) and counts one airing per run per source (`heard_runs`; hearings under 10 minutes apart are one airing; runs unheard for 14 days are dropped). A turn is aired when 60% of its runs were in two earlier airings. A voice with 30 aired words or more, making 60% of its judged words, is a promo voice (`speakers.promo`) for as long as that holds: the namer, the captioner and the voice matcher do not name it, and a name it already has stays for when it speaks live (a host who reads a promo and then talks stops being one). Fiber stores the flag, and while it is set links the voice to no person, matches it to nobody and keeps no voiceprint of it; the streams page shows those turns as promos and leaves them out of the naming shares. Promo voices are not remembered by voiceprint: hosts voice the promos of their own shows. |
| Known limits | A new promo is recognised from its third airing. A voice the diarizer mixed from a promo and a live speaker follows whichever holds most of its words. The match thresholds (0.75, margin 0.05) were checked on one day of sessions only: the same person scored 0.85 to 0.998 across sessions, strangers under 0.45. |

## 11. Lookups on YouTube

Every "is it live?" question is a yt-dlp lookup, and a steady run of them from one address gets that address refused.

| | |
| --- | --- |
| Pacing | The scheduler probes an idle source at most once per 5 minutes, and a source with a running session not at all: the session sees its own broadcast end. |
| A refusal | yt-dlp's "Sign in to confirm you're not a bot" (or a 429) is a `BlockedError`, not "not live". `/probe` answers `blocked: true`; the scheduler then leaves the source alone for 5 minutes, doubling to 2 hours, until a lookup is answered. |
| In a session | A refused lookup ends the read at once (no retries); the caption video waits 30 minutes before it asks again. |
| Seen from Fiber | The heartbeat lists the refused sources (`blocked`), and the streams page says so above the feed. |

## 12. Video runs: a recording, not a stream

A live stream has no end, so its speakers are labelled as the audio arrives and corrected for the next minute and a half.
A recording has an end, so a **video run** does each thing once, over all of it. Fiber queues YouTube links and offers them
in the plan (`videos[]` of `GET /api/box/plan`: `video_id`, `source_id`, `url`, `images`, `requested_at`).

| | Live stream | Video run |
| --- | --- | --- |
| Session `kind` | `live` | `video` |
| Reading | at the live edge, in real time | from the start, as fast as it downloads |
| Speaker separation | `diar_mode: 'rolling'`: 60 s re-read every 10 s, merges every 120 s | `diar_mode: 'whole'`: one pass over the whole file when the audio has ended |
| Naming | every 60 s from the last 180 s; captions always | once at the end, with the title, description and chapters; captions and cards only when `images` is set |
| Promo voices | detected | off |
| Settling and pushing | each turn 90 s after it ends | all turns at once, only when the run is complete |

**Slots.** `MAX_SLOTS` is 5 and both kinds share them. Each pass the scheduler keeps running streams, then running videos,
then starts new streams by priority, then queued videos, oldest request first. A running video is never stopped for a
stream. It is stopped only when its link left the plan (cancelled) or the slots were lowered, videos before streams, newest
first. A session started by hand counts against the slots too.

**Whole-file mode** (`speech/session.py`, `speech/diarization.py` `diarize_whole`). Before reading, one
`yt-dlp --dump-single-json` call gives the video's `media` (title, channel, description, chapters, tags, upload time,
length), sent with `session.started`. A broadcast that is still live is refused ("this is a live stream; a video run needs a
recording"), and so is a recording over 4 hours. The audio is kept; when it ends, one pyannote pass labels the whole file,
and the service sends `speaker.new` for each voice, one `diar.turns` whose window is the whole recording,
`speaker.voices`, then `session.ended`. One whole-file pass runs at a time across sessions; others wait. While a run reads,
waits or diarizes, `health` events keep coming at least every 30 s with `phase` (`reading`, `waiting`, `diarizing`).

**Complete or not.** A video session is `complete` only once that whole-file `diar.turns` is stored. A run that ends
before it (a failed download, a stop) settles no turns and pushes none: half a transcript with no speakers is not worth
filing. Its `error_kind` says why: `failed` (counts as one of Fiber's three tries; a start that fails because speech is
down is `stopped`, not `failed`), `blocked` (YouTube refused the box;
video runs are then held back 5 minutes, doubling to 2 hours, and no try is counted) or `stopped`.

**The thumbnail** (`worker/src/agents/thumbnail.ts`, prompt `thumbnail/v1`, table `thumbnails`). On the final run of a
complete video, before the naming call, the box downloads the video's thumbnail (`i.ytimg.com/vi/<id>/maxresdefault.jpg`,
else `hqdefault.jpg`) and makes one vision call over it. Conference uploads print a card per speaker: a photo, the name,
the role, often an X handle, and a MODERATOR tag on one. The call answers each printed person's `name` (no honorific),
`role`, `handle`, `moderator`, and the boxes of the `photo` and the whole `card` as fractions of the picture. A name
of one word is dropped; a thumbnail that prints no names (a news show's presenters under its logo) reads nobody. It is
read once per session and stored with the picture; `thumbnail: false` in the session config turns it off. The picture and
its people go to Fiber once, on the session of a batch (`thumbnail: {jpeg_b64, people}`).

**Cards in the video** (`speech/captions.py` `CardReading`, `worker/src/pipeline/cards.ts`, prompt `card/v1`, table
`card_frames`). A recording often opens on a card that prints who is on stage (a title slide with a photo, name and role,
or one card per panellist) while nobody talks yet. The caption band cannot use it: it may sit outside the band, and a
caption span with no speech under it is rejected. So a video run with `images` set (`cards: true`) reads the whole
picture too: every picture for the first `card_lead_s` (180 s), then one every `card_every_s` (10 s), skipping one that
looks like the last one read, and sends `card.frame {t, ocr_text, frame_b64}` when the words changed. The worker keeps
every frame's time and keeps the picture only when its text reads like a name (two capitalised words, also run together
as the OCR often reads them: "RayDalio"). On the final run, before the naming call, it reads at most `card_max_reads` (8)
kept frames with the thumbnail's vision call, earliest first, skipping the same card again and the set's banner (words
seen on 3 other pictures). The people they print join the thumbnail's as one printed roster (a picture printing more than
`card_max_people`, 6, is a programme and is left out), which the naming call sees as the thumbnail's people and code
uses as it uses the thumbnail. Then a card of one person names by its timing (`cardTimeNames`): the voice holding
`card_share` (70%) of the first `card_talk_s` (60 s) of talk from the card on is that person (`thumbnail`, 0.75, the
evidence saying so), unless that voice says the person's name in it (a host introducing a guest), already holds someone
else, or the person is held by another voice; one voice given two people, or one person given two voices, names neither.
A one-word name from the transcript ("James", as a host says it) is the printed person of that first name when exactly one
has it. A first name misheard (`heardAs`: "Harney" for Hani, "Salima" for Selim) is the printed person whose first name
is closest, with the same first letter, at most half its letters apart, and nobody printed as close; a quote that hands
over to such a word, capitalised and not opening its sentence, proves that printed person's name. Fiber gets the cards that print someone on the run's last batch (`cards: [{t, jpeg_b64, people}]`, table
`video_cards`) and takes a card speaker's photo and proof crop from the card that printed them. A replay reads no cards.

**Naming a recording** (`worker/src/ingest/video-namer.ts`, `pipeline/video-naming.ts`, prompt `name-video/v2`). One model
call on the final run, after captions are judged and before turns settle, and only when the run is complete and a voice is
still unnamed. The input is the title, channel, description, chapters, tags, the thumbnail's people, each speaker's share of the talk, and the whole
transcript; past 120,000 characters the transcript is cut to its first 300 s, each speaker's first 3 lines and the minute
either side of each chapter start. Every proposal names its proof, and code checks it:

| Proof | Accepted when | Stored as |
| --- | --- | --- |
| `quote` | the quote is a transcript line, contains the name, and confidence is 0.7 or more | `transcript`, the model's confidence |
| `chapter` | the quote is a chapter of this video that reads as a person ("Katrina Dudley, Franklin Templeton"); that voice has at least half the talk in the chapter's range and talks more inside it than outside | `description`, 0.8 |
| `sole` | one voice has 90% of all talk, and the quoted title or description line presents exactly one person as the speaker: "with" or "by" them, or the name beside a firm. A title that is only about a person ("Michael Saylor \| Fed Decision") proves nothing | `description`, 0.85 |
| `thumbnail` | the name is the person the thumbnail marks as moderator, and the quote is a transcript line of that same voice (the model quotes one that moderates, such as the panel introduction). Nobody else on the thumbnail is named this way | `thumbnail`, 0.8, with the card's role |

Then code applies what the thumbnail settles (`thumbnailNames`). A voice named from the transcript or the description
whose name is a thumbnail person (through an honorific and a misheard spelling: "Lord Ed Vasey" is Ed Vaizey) takes the
card's spelling and role, keeps its confidence, and is stored as `thumbnail`, also when the card changes nothing: the card
confirms the name, and only a confirmed name may make a person in Fiber and carry the card's photo there. And when the thumbnail shows exactly as many
people as there are voices with 5% of the talk or more, all but one of those voices hold a different thumbnail person and the
last holds no name, the last voice is the last person (`thumbnail`, 0.75, the evidence naming the other voices). A caption
name or a known voice is never changed by the thumbnail, but counts as a voice holding its person.

A name is never taken from a list of hosts or guests alone. One name proved from the description for two voices names
neither. A name the transcript misheard takes the publisher's spelling (the thumbnail's, the chapters' or the tags') when exactly one listed person fits, honorifics aside ("Jonathan
Farrow" becomes "Jonathan Ferro"; a short last name must be closer, so "Barr" never becomes "Burry"). A known voice and a caption name outrank this pass and are not asked about. Every
proposal is kept in `name_proposals` with its verdict.

**What Fiber sees.** While a video runs, its session is pushed as `live` with no turns, and the heartbeat's `running[]`
entry carries `kind: 'video'`, `video_id` and `progress {read_s, duration_s}`. When it is complete the turns go out in
order and the batch with the last one carries `status: 'stopped'`, `complete: true` and `media`. A finished video is not
started again until Fiber has acknowledged that batch.
