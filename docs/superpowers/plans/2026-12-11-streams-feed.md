# Streams Feed Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `/streams` Developer page where every transcript turn the stream box pushes appears as a card, newest on top, live.

**Architecture:** Pure helpers in `web/lib/stream-feed.ts` (speaker resolution, said-at time, box online state), queries in
`web/lib/streams.ts`, a JSON page route and a Server-Sent Events route under `web/app/api/streams/`, a server page that
renders the first 50 cards, and a client `StreamFeed` component that takes live turns and speaker updates.

**Tech Stack:** Next.js 16 app router, React 19, pg, Tailwind 4, node:test.

**Spec:** `docs/superpowers/specs/2026-12-11-stream-transcripts-design.md`

## Global Constraints

- Reads only Fiber's Postgres; never calls the box.
- Live sessions only: `stream_sessions.kind = 'live'`.
- 50 cards per page; 3 s poll; box offline when its last heartbeat was received more than 90 s ago.
- No tables, counters, ids, model names or confidence numbers on the page.
- Every test and build runs under `.superpowers/capped <seconds>`.

## Review Focus

- A speaker merged into another that was itself merged (S5 → S3 → S1): the card shows S1's name; a merge cycle must not hang.
- A turn with a null speaker label: "Unknown speaker", not a crash.
- A session with a null `started_at`: the card's time is the turn's arrival time.
- A speaker named after its cards are on screen: those cards relabel without reload.
- A source filter in the URL: the live route delivers only that source's turns.

---

### Task 1: Pure helpers — `web/lib/stream-feed.ts`, tested in `web/lib/stream-feed.test.ts`

**Produces:**
- `type FeedTurn = { id: number; sessionId: string; sourceId: string; label: string | null; text: string; at: string }`
- `type FeedSpeaker = { sessionId: string; label: string; name: string | null; role: string | null; mergedInto: string | null; entityId: string | null; image: string | null }`
- `speakerKey(sessionId, label): string`
- `resolveSpeaker(sessionId, label, speakers: Map<string, FeedSpeaker>): { name: string; avatar: string; image: string | null; entityId: string | null; role: string | null }` — follows `mergedInto` (cycle-safe), "Speaker 3" for unnamed `S3`, "Unknown speaker" for null.
- `saidAt(startedAt: Date | null, t0: number, createdAt: Date): string` (ISO)
- `boxOnline(receivedAt: string | null, now: number): boolean` (90 s)

Tests pin each Review Focus line that is pure.

### Task 2: Queries and routes

- `web/lib/streams.ts`: `feedPage({ source, before, limit })`, `feedAfter({ source, after })`, `speakersFor(sessionIds)`, `speakersChangedSince(since)`, `feedSources()`, `boxSeen()`, `dbNow()`.
- `GET /api/streams/feed?source=&before=` → `{ turns, speakers }`.
- `GET /api/streams/live?source=&after=&since=` → SSE: `turns` (id = last turn id), `speakers`, `box` events every 3 s.

### Task 3: Page, card, sidebar

- `web/app/streams/page.tsx`, `web/components/StreamFeed.tsx`, sidebar entry "Streams" in Developer, `feed-in` animation in `globals.css`.
- Verify: `tsc --noEmit`, `next build`, and the page against a scratch Postgres seeded with fake box data, checked in a browser.
