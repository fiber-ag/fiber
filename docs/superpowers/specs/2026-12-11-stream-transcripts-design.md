# Streams feed: watch the transcripts the box pushes

Date: 2026-12-11. Status: awaiting approval.

## Intent

The stream box pushes settled transcript turns (plus sessions, speakers and a heartbeat) to Fiber through
`/api/box/ingest`. Nothing in the web app shows them. The owner wants to watch that incoming data as it lands: a clean
feed, like a social media timeline, where each pushed turn is a card and new cards appear live. No dashboard noise.

## Goals

- Every turn the box pushes shows up as a card, newest on top, without reloading.
- A card reads at a glance: who said it, on which stream, when, and what.

## Non-goals

- Box controls, slot counts, lag, outbox depth, session tables: the `/box` page of the stream-box design, later.
- Recorded videos (`stream_sessions.kind = 'video'`).
- Anything faster than the box's settle delay (about 3 minutes behind speech, plus up to 15 s per push).

## Anti-goals

- Noise: tables, counters, ids, model names, confidence numbers on the page.
- Fiber calling the box. The page reads only Fiber's Postgres.
- A speaker shown under a label that was merged away.

## Approaches

- **A. New Developer page fed by a live-updates route** (picked).
- B. Expand the Status page's Sessions tab. Rejected: reloads, and it lives among the noise the owner does not want.
- C. The full `/box` control page. Rejected: controls were not asked for.

## Design

`/streams`, "Streams" in the sidebar's Developer group. Public like the other Developer pages.

```
Streams                                                        ● Live

 All   Bloomberg   Fed

┌────────────────────────────────────────────────────────────┐
│ (LA) Lisa Abramowicz · Bloomberg · just now                │   ← new card slides in on top
│ The Fed is not going to cut in March, and the market is    │
│ still pricing two cuts by June.                            │
└────────────────────────────────────────────────────────────┘
┌────────────────────────────────────────────────────────────┐
│ (S3) Speaker 3 · Bloomberg · 1 min ago                     │
│ Well, I'd push back on that…                               │
└────────────────────────────────────────────────────────────┘
```

- **Card**: avatar (the linked person's avatar if the speaker has an entity, else initials, else the speaker number),
  speaker name (or "Speaker 3" until the box names them), source name, relative time of when it was said
  (`started_at + t0`; the arrival time when `started_at` is null), and the text. Nothing else. Hovering the time
  shows the exact time.
- **Speakers** resolve through `stream_speakers.merged_into` to the surviving speaker. When a speaker is named or merged
  later, cards already on screen update quietly.
- **Live**: `GET /api/streams/turns` is a Server-Sent Events route on the pattern of `/api/signals/stream`. Every 3 s it
  sends turns with `stream_segments.id` above the last one sent (honouring `Last-Event-ID`), plus changed speakers. New
  cards slide in at the top with a short fade. A reader scrolled down the feed keeps their place.
- **Filter**: one row of source chips, only sources with a turn in the last 24 h. "All" is the default; the choice lives in
  the URL (`?source=<id>`).
- **Feed depth**: the newest 50 cards on load, more as the reader scrolls (endless scroll, like `LiveFeed`).
- **Status**: one pill top right. "● Live" while the box's last heartbeat is under 90 s old; grey "Box offline · seen
  4 min ago" otherwise, so a quiet feed can be told apart from a dead box. No other health information.
- **Empty**: "Nothing from the box in the last 24 hours."
- Queries in `web/lib/streams.ts`; pure helpers (speaker resolution, said-at time, online state) unit-tested alongside, as
  other `web/lib` modules are. Cards follow the look of the existing claim cards so the page fits the site.

## Calls made (correct any)

- Route `/streams`, label "Streams"; public.
- Newest on top; 50 per page; 3 s poll; 90 s offline threshold.
- Only live sessions; videos excluded.

## Left to the builder

- Component split and animation detail.
- Before writing the route and page, read `web/node_modules/next/dist/docs/` (`web/AGENTS.md`).
- Run every test and build under `.superpowers/capped`.
