# Pipeline Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `/pipeline` Developer page that shows the stream pipeline as a data flow with an entity table per output.

**Architecture:** A typed data file per pipeline (`web/lib/pipelines/stream.ts`) with shared types in
`web/lib/pipelines/types.ts`; a drift test that parses `db/migrations/` for the Fiber tables and columns the file names;
a server-rendered page `web/app/pipeline/page.tsx` with section tabs, band labels, process cards and entity tables.

**Tech Stack:** Next.js 16 app router (server components only), Tailwind 4, node:test.

**Spec:** `docs/superpowers/specs/2026-12-11-pipeline-page-design.md`

## Global Constraints

- No client JavaScript, no graph library, no live data.
- Tables list data fields only; no `created_at`/audit columns; no example values.
- Field lists match `stream/worker/src/contracts.ts`, `stream/worker/db/migrations/` and `db/migrations/`.
- Every test and build runs under `.superpowers/capped <seconds>`.

## Review Focus

- A Fiber entity names a column added by `alter table … add column`, not in its `create table`: the drift test must accept it.
- A column dropped later (`drop column`): the drift test must reject it.
- A section id in the URL that does not exist: the page shows the first section, not a 404.
- Narrow screens: the process card stacks above its tables; tables scroll horizontally rather than overflow.
- An entity that is updated rather than created by a step: its header says so.

---

### Task 1: Types, stream data and drift test

**Files:** Create `web/lib/pipelines/types.ts`, `web/lib/pipelines/stream.ts`, `web/lib/pipelines/index.ts`,
`web/lib/pipelines/schema.ts`, Test `web/lib/pipelines/pipelines.test.ts`.

**Produces:**
- `type Field = { name: string; type: string; note?: string; key?: "pk" | "fk"; ref?: string }`
- `type Entity = { name: string; where: string; table?: string; updates?: boolean; fields: Field[] }` — `table` set for Fiber tables; a field whose name has no `[]`, `.` or `{` is a column then.
- `type Step = { band: "box" | "https" | "fiber"; role: "in" | "step" | "out"; title: string; runs: string; does: string; produces: Entity[] }`
- `type Pipeline = { id: string; label: string; summary: string; steps: Step[] }`
- `PIPELINES: Pipeline[]` (stream first); `pickPipeline(id: string | undefined): Pipeline`.
- `fiberColumns(sql: string[]): Map<string, Set<string>>` — create table columns, plus add column, minus drop column.

Tests: drift (every Fiber entity column exists), `fiberColumns` handles add/drop column, `pickPipeline` falls back.

### Task 2: Page and sidebar

`web/app/pipeline/page.tsx`, sidebar entry "Pipeline" after Streams. Verify with `tsc`, `next build`, a screenshot.
