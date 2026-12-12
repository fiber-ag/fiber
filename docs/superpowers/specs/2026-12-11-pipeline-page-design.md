# Pipeline page: how stream data flows and changes shape

Date: 2026-12-11. Status: awaiting approval.

## Intent

The owner wants to understand how data moves through Fiber's services: what comes in, what each step does to it, and
what comes out, with the shape of the data at every point. Monitor shows whether services run; it says nothing about
how data is processed. A new **Pipeline** page in the Developer group fills that gap. It starts with one section,
**Stream**; other pipelines (articles, videos) are added later as further sections.

## Goals

- Read the stream pipeline top to bottom as a data flow: input, each process, output.
- Every data entity the flow produces is shown as a schema table, like an entity diagram: fields and types.
- Clean and quiet: no status, no counts, no live data, nothing that is not the flow or the schemas.

## Non-goals

- Live data, counts or health (Monitor, Streams).
- Pipelines other than Stream, for now.
- Every column of every table: a table lists the fields that carry the data, not bookkeeping (`created_at`, audit ids).

## Approaches

- **A. A hand-written flow page from one data file** (picked). Exact wording, both box and Fiber sides, cheap to extend.
- B. Fields read from the live database schema. Rejected: the box's data is not in Fiber's database, and raw columns
  explain less than written labels.
- C. An interactive zoomable graph like Monitor's. Rejected: field tables on a pan-and-zoom canvas are hard to read.

## Revision (2026-12-11): a diagram

The first build (a vertical list of steps with schema tables) was not readable enough. The owner asked for a diagram
with clearer flows and click-to-expand details, so approach C is now the one built, with the same data file:

- `@xyflow/react` canvas (already used by Monitor and Database). One row per step: the process node on the left, its
  outputs framed together on the right, one line in from the previous outputs and one line out. Bands (GPU box, HTTPS,
  Fiber) are shaded backgrounds behind their rows.
- A data card shows its name, where it lives and its field count. Clicking a step or a card opens a side panel: a step
  shows what it does, what it takes and what it produces; a card shows its full field table, and the steps that make and
  read it. Every chip and foreign-key link in the panel jumps to that node. The lines around the selection light up with
  a moving dot; everything else fades. Escape or a click on the canvas closes the panel.
- Mouse wheel scrolls the flow; pinch or the controls zoom; the fit button shows the whole pipeline.

The sections below describe the first build; the stage list, entities and drift test still apply.

## Design

`/pipeline`, "Pipeline" in the sidebar's Developer group. A row of section tabs at the top (only "Stream" for now; the
tab is in the URL, `?section=stream`).

The page is one vertical flow in three bands, labelled quietly at the left: **On the GPU box**, **Over HTTPS**,
**In Fiber**. Each step is a row: on the left a process card (name, where it runs, one line on what it does); on the
right the entity table(s) it produces. A thin arrow joins each row to the next. Input at the top, output at the bottom.

```
 IN    YouTube live stream                     ┌ source ─────────────── Fiber · sources ┐
       Fiber's plan names the streams to run   │ id         text   bloomberg-live       │
                                               │ url        text                         │
                                               │ priority   int                          │
                                               └─────────────────────────────────────────┘
          │
 BOX   Transcribe · speech · Whisper           ┌ asr.segment ─────────── event ──────────┐
       5–15 s chunks of audio → words          │ t0, t1     seconds                      │
                                               │ text       text                         │
                                               │ words[]    { w, t0, t1, p }             │
                                               └─────────────────────────────────────────┘
          │
          …
          │
 OUT   Extract claims · arguments agent        ┌ claim ─────────────────── Fiber · claims ┐
                                               │ statement  text                          │
                                               │ stance     bullish | bearish | neutral   │
                                               │ …                                        │
                                               └──────────────────────────────────────────┘
```

Entity table: a header with the entity name and where it lives (event, box table, Fiber table), then one row per field:
name (monospace), type (enum values written out), and a short muted note only where the name does not say it. Primary
and foreign keys are marked with a small key/link glyph. A field that joins to another entity on the page names it
(`speaker_id → speaker`).

### The Stream section

| # | Band | Process (where) | Produces |
|---|---|---|---|
| in | box | Plan (Fiber → box, every 15 s) | **source**: id, url, priority, enabled |
| 1 | box | Capture (speech: yt-dlp, ffmpeg) | **audio frame**: t, 0.5 s of 16 kHz mono PCM |
| 2 | box | Transcribe (speech: Whisper large-v3) | **asr.segment**: t0, t1, text, words[{w, t0, t1, p}] |
| 3 | box | Separate speakers (speech: pyannote, last 60 s every 10 s) | **diar.turns**: window, turns[{t0, t1, speaker_id}]; **speaker.new / speaker.merged** |
| 4 | box | Assign words to speakers (worker) | **segment** (box): t0, t1, text, words[{…, speaker_id}] |
| 5 | box | Name speakers (worker: LLM on transcript, OCR on captions) | **speaker** (box): speaker_id, name, role, confidence, quote, name_source, merged_into |
| 6 | box | Settle into turns (worker: after 180 s of stream time) | **turn**: session_id, seq, t0, t1, speaker_id, text |
| 7 | https | Push (worker → `POST /api/box/ingest`, every 15 s) | **ingest batch**: sessions[], speakers[], turns[], heartbeat |
| 8 | fiber | Store (ingest route) | **stream_sessions**, **stream_speakers**, **stream_segments** |
| 9 | fiber | Build episodes and spans | **episode**, **span** (ord, text, t0, t1, said_at, voice_label, person_id, noise) |
| 10 | fiber | Label noise (LLM) | span.noise: conversation \| promo \| prompting \| replay \| other |
| 11 | fiber | Link speakers to people | stream_speakers.entity_id, span.person_id → **entity** (person) |
| out | fiber | Extract claims (arguments agent, 180 s windows) | **claim** (statement, stance, certainty, target, prediction, first_said_at) and **edges** (voices, evidenced_by, about) |

The exact field lists are copied from the code at build time: `stream/worker/src/contracts.ts` and
`stream/worker/db/migrations/` for the box, `db/migrations/` for Fiber.

### Data and drift

- The section is one typed data file, `web/lib/pipelines/stream.ts` (steps, entities, fields). A second pipeline is a
  second file plus a tab.
- A unit test checks that every Fiber table and column the file names exists in `db/migrations/`, so a renamed column
  fails the test instead of leaving the page wrong.
- Plain server-rendered HTML and CSS; no client JavaScript, no graph library.

## Calls made (correct any)

- Route `/pipeline`, label "Pipeline", next to Streams in Developer.
- Fields only, no example values (keeps the tables quiet).
- Bookkeeping columns left out of the tables.
- Steps whose output is the same entity updated (noise, speaker linking) show only the fields they set.

## Left to the builder

- Visual detail within the site's existing look (Geist, `line`, `ink` tokens).
- Before writing the page, read `web/node_modules/next/dist/docs/` (`web/AGENTS.md`).
- Run every test and build under `.superpowers/capped`.
