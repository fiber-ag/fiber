# Phase 2: Streams Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stream sessions become `stream` episodes whose spans are speaker turns on the global clock. A `noise` agent labels each span, a `speaker` stage sets `spans.person_id` with confidence and evidence, and conversation spans go through entities, the `arguments` agent and merge, so stream claims reach `/feed` within a few minutes.

**Architecture:** Each stage runs inside `pipelineOnce`, every 30 s, and is idempotent. Spans are built from `stream_segments` that have no `span_id`. Noise labels go on spans with `noise is null`, in batches. Speaker names come from the session's `named_seq` cursor, as in `src/speakers.ts`. Arguments run on fixed 180 s windows of one episode, keyed by `llm_calls` subject `window:<episode>:<bucket>`. All agents run on `runAgent`.

**Tech Stack:** Node 26 native TypeScript, `node:test`, Postgres 16 via `pg`, Next.js 16 (`web/`), models through `src/llm.ts`.

**Spec:** `docs/superpowers/specs/2026-12-05-agent-pipeline-design.md`, build step 2 ("Streams: noise removal and speaker identification"), stages 1–3.

## Global Constraints

- Postgres 16 with `pg_trgm` only. No new npm dependencies. Models only through `src/llm.ts`.
- Code computes every number (times, confidences, counts). The model never writes one.
- A draft that fails a check is dropped with a reason in `llm_calls.dropped`, never repaired.
- A prompt file is never edited once calls exist for its version. Changes go in a new file.
- Migration number is `019` (`db/migrations/019_streams.sql`). 020 and 021 belong to other threads.
- Never read or print `.env`. Real runs use `node src/cli.ts …` without `--env-file`.
- Tests: `pnpm test`, or `node --test test/<file>.test.ts`, against `TEST_DATABASE_URL`, each test in its own schema (the `test/pipeline.test.ts` pattern).
- Branch `feat/phase-2-streams`. Commit only; no push or merge.
- `web/`: edit only `web/lib/monitor.ts` and the `streams`, `noise` and `speaker` nodes and their edges in `web/components/PipelineFlow.tsx`.
- Out of scope: voiceprints and identity memory (phase 4), image-based speaker detection.

## Decisions for review

1. **Speaker entities.** Most stream speakers are not in the registry. Of 23 named speakers today, none links to an entity, so `person_id` would almost always stay null. The plan does this: a named speaker whose name has at least two words gets an existing `person` entity with the same id `p:<slug>`, or a new one with `meta {"origin":"speaker", "session", "evidence"}` and **no alias**, so triage never matches it in text. A first name alone ("Olivia") gets no entity, and the span keeps only its voice label. The cost: a name that speech-to-text misspells becomes its own person ("Parmi Olson"). Phase 4 and the cleaning agent merge these with `alias_of`.
2. **Confidence is a fixed number from code.** It is 0.9 when the name links to a registry person, and 0.7 for a created entity. Both need the name to be evidenced verbatim in the transcript (`isEvidenced`). Phase 4 voiceprints replace these numbers with similarity scores.
3. **Stream arguments use their own prompt file, `prompts/arguments/stream-v1.md`.** The agent id stays `arguments`. Article v1 is frozen and written for articles. Its pending queries filter by version, so the two never collide.
4. **Windows are 180 s buckets of `t0`.** A window is ready when every span in it has a noise label (or has given up after 3 attempts), and when either a later span exists or the session is final. A session counts as final when its status is `stopped` or `error`, or when no segment has arrived for 10 minutes. The session `4c134093…` has said `live` since 2026-12-04. Worst-case lag from speech to claim is about 180 s, plus one poll and two pipeline passes: roughly 5 minutes.

## Review Focus

1. **A session with no diarization** (every segment has a null speaker, as in the legacy session where `seq` is null). Spans are cut at 600 characters with a null `voice_label`. No speaker call is made, and conversation spans still reach arguments. Test in Task 1 and Task 4.
2. **A stream that says `live` but stopped sending.** After 10 minutes it counts as final, so its last turn and last window are flushed. Test in Task 1 (`streamSpans` final) and Task 4 (window readiness).
3. **A noise answer that skips, repeats or invents an ord.** The well-formed labels are stored. Each broken part is dropped with a reason. A span that never gets a label stops being retried after 3 calls start at it. Test in Task 2.
4. **The same full name in two sessions, a registry person, and a first name only.** These reuse one entity, link to the registry, and create no entity, in that order. Test in Task 3.
5. **A pass with no new segments.** It makes no spans, no calls and no claims. Test in Task 4.

---

## File structure

| File | Responsibility |
|---|---|
| `db/migrations/019_streams.sql` | `stream_segments.span_id`, span noise and speaker provenance columns, indexes |
| `src/pipeline/streams.ts` | Stages 0 and 1 for streams: `streamSpans` (pure), `buildStreamEpisodes` |
| `src/pipeline/noise.ts`, `prompts/noise/v1.md` | Stage 2: the `noise` agent, its pending batches |
| `src/pipeline/speaker.ts`, `prompts/speaker/v1.md` | Stage 3: the `speaker` agent (a port of `nameSpeakers` onto `runAgent`), `assignSpeakers` in code |
| `src/pipeline/arguments.ts`, `src/pipeline/merge.ts`, `src/pipeline/run.ts`, `prompts/arguments/stream-v1.md` | Stream windows for stage 4b, the voice check in merge, and the wiring |
| `src/agent.ts` | `Subject.kind` gains `'window'` |
| `src/cli.ts` | `pipeline --streams` runs the stream stages only |
| `web/lib/monitor.ts`, `web/components/PipelineFlow.tsx` | Stream counts, and three nodes flipped to live |

---

### Task 1: Stream episodes and turn spans

**Files:**
- Create: `db/migrations/019_streams.sql`, `src/pipeline/streams.ts`, `test/streams.test.ts`

**Interfaces:**
- Produces:
  - `type Seg = { id: string; t0: number; t1: number; text: string; speaker: string | null }`
  - `type TurnSpan = { text: string; t0: number; t1: number; voice_label: string | null; segIds: string[] }`
  - `streamSpans(segs: Seg[], final: boolean, maxChars = 600): TurnSpan[]`. It returns closed turns only: a run of consecutive segments with the same speaker (null counts as a speaker), cut at a segment boundary before `text` would pass `maxChars`. The last run is open unless `final` is true, or unless it has already been cut.
  - `buildStreamEpisodes(db: Db): Promise<{ episodes: number; spans: number }>`
  - `FINAL_SQL`: a SQL boolean expression over a session alias `s`: `s.status in ('stopped','error') or (select max(created_at) from stream_segments g where g.session_id = s.id) < now() - interval '10 minutes'`. Task 4 reuses it.

- [ ] **Step 1: Write `019_streams.sql`**

```sql
alter table stream_segments add column span_id bigint references spans on delete set null;
create index stream_segments_unspanned on stream_segments (session_id, t0) where span_id is null;
alter table spans
  add column noise_call_id bigint references llm_calls,
  add column person_confidence real check (person_confidence between 0 and 1),
  add column person_evidence text,
  add column person_call_id bigint references llm_calls;
create index spans_unlabeled on spans (episode_id, ord) where noise is null;
create unique index episodes_stream_session on episodes (stream_session_id) where kind = 'stream';
create index episode_items_episode on episode_items (episode_id);
```

`episode_items_episode` closes a known follow-up from phase 1.

- [ ] **Step 2: Write the failing tests** in `test/streams.test.ts`

```ts
const seg = (id: string, t0: number, speaker: string | null, text = `w${id}`) => ({ id, t0, t1: t0 + 2, text, speaker });
test('streamSpans groups turns, keeps the open turn, cuts long turns', () => {
  const segs = [seg('1', 0, 'S1'), seg('2', 2, 'S1'), seg('3', 4, 'S2'), seg('4', 6, 'S2')];
  assert.deepEqual(streamSpans(segs, false).map((s) => [s.voice_label, s.segIds]), [['S1', ['1', '2']]]);
  assert.deepEqual(streamSpans(segs, true).map((s) => [s.voice_label, s.text, s.t0, s.t1]), [['S1', 'w1 w2', 0, 4], ['S2', 'w3 w4', 4, 8]]);
  const long = Array.from({ length: 20 }, (_, i) => seg(String(i), i * 2, null, 'x'.repeat(50)));
  const cut = streamSpans(long, false);
  assert.ok(cut.length >= 1 && cut.every((s) => s.text.length <= 600 && s.voice_label === null));
});
test('buildStreamEpisodes makes one episode per session, spans on the global clock, and is idempotent', async () => {
  // isolated schema; source 'bb' kind 'stream'; session X started 2026-12-01T10:00:00Z status 'stopped' with segments
  // S1 "Bitcoin is going higher" t0=0, S2 "I disagree" t0=5; one window item with stream_session_id X; entity cg:bitcoin alias 'Bitcoin'.
  assert.deepEqual(await buildStreamEpisodes(db), { episodes: 1, spans: 2 });
  const spans = (await db.query(`select ord, voice_label, t0, said_at from spans order by ord`)).rows;
  assert.deepEqual(spans.map((s) => [s.ord, s.voice_label, s.t0]), [[0, 'S1', 0], [1, 'S2', 5]]);
  assert.equal(spans[1].said_at.toISOString(), '2026-12-01T10:00:05.000Z');
  assert.equal((await db.query(`select count(*)::int n from span_mentions where entity_id = 'cg:bitcoin'`)).rows[0].n, 1);
  assert.equal((await db.query(`select count(*)::int n from episode_items`)).rows[0].n, 1);
  assert.equal((await db.query(`select count(*)::int n from stream_segments where span_id is null`)).rows[0].n, 0);
  assert.deepEqual(await buildStreamEpisodes(db), { episodes: 0, spans: 0 });
  // a 'live' session whose last segment arrived 11 minutes ago flushes its open turn
});
```

- [ ] **Step 3: Run the tests and confirm they fail.** Run `node --test test/streams.test.ts`. Expected: FAIL, with `Cannot find module '../src/pipeline/streams.ts'`.

- [ ] **Step 4: Implement `src/pipeline/streams.ts`.** For each session with `started_at` and with unspanned segments, `buildStreamEpisodes` does the following:
  - upserts the episode: kind `stream`, `url https://www.youtube.com/watch?v=<video_id>`, the title from `windowItem`'s naming without the times, `published_at = started_at`;
  - links unlinked window items (`items.stream_session_id`);
  - runs `streamSpans` over the unspanned segments, ordered by `t0, seq, id`, with `FINAL_SQL`;
  - inserts each span with `ord` continuing from the episode's highest ord, `said_at = started_at + t0` seconds, and `char_start 0`, `char_end text.length`. Mark it with `// ponytail:`, because stream spans are addressed by `t0`/`t1`, not by character;
  - adds `span_mentions` through the matcher, as `buildArticleEpisodes` does;
  - sets `stream_segments.span_id`.

  Each session runs in one transaction. A failure is logged and does not stop the other sessions.

- [ ] **Step 5: Run the tests and confirm they pass.** Run `node --test test/streams.test.ts test/graph-schema.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit** with `feat(streams): stream episodes and speaker-turn spans`.

### Task 2: Noise agent

**Files:**
- Create: `src/pipeline/noise.ts`, `prompts/noise/v1.md`, `test/noise.test.ts`
- Modify: `src/agent.ts` (`Subject.kind` adds `'window'`; Task 4 uses it)

**Interfaces:**
- Consumes: `runAgent`, `Agent`, `loadPrompt`.
- Produces:
  - `NOISE = ['conversation', 'promo', 'prompting', 'replay', 'other'] as const`
  - `NOISE_PROMPT = 'v1'`
  - `type NoiseInput = { episodeId: string; spans: { id: string; ord: number; voice_label: string | null; text: string }[] }`
  - `noiseAgent(prompt?: Prompt): Promise<Agent<NoiseInput, { labels: { ord: number; noise: Noise }[] }, { labelled: number; dropped: string[] }>>`. The agent uses model `haiku`. Its schema is `{labels: [{ord: integer, noise: enum NOISE}]}`.
  - `checkNoise(draft, input): { labels: Map<string /*span id*/, Noise>; dropped: string[] }`. Its reasons are `span N not in batch`, `span N labelled twice` (both labels are dropped) and `span N: no label`.
  - `pendingNoise(db, limit: number | null): Promise<NoiseInput[]>`. Per stream episode, it returns at most 40 spans in ord order where `noise is null`, and where fewer than 3 `noise` calls have `subject_kind 'span'` and `subject_id = span.id`.
  - `noiseOnce(db, run?): Promise<{ calls: number; errors: number; labelled: number; dropped: number; cost_usd: number }>`. The subject of each call is `{ kind: 'span', id: firstSpan.id }`.
- The prompt defines the labels for a financial TV stream:
  - `conversation`: anchors' reporting, interviews and live discussion;
  - `promo`: adverts and channel or product promotion ("subscribers can watch…");
  - `prompting`: teasers and calls to action ("coming up next…", "stay with us", "head to …");
  - `replay`: a pre-recorded package or a clip played again;
  - `other`: music, "Thank you.", noise, or fragments.

  The prompt says: "When unsure between conversation and anything else, choose conversation only if a market-relevant assertion could be made in it."

- [ ] **Step 1: Write the failing tests** in `test/noise.test.ts`.

```ts
test('checkNoise keeps good labels and drops broken parts', () => {
  const input = { episodeId: '1', spans: [0, 1, 2, 3].map((o) => ({ id: String(10 + o), ord: o, voice_label: 'S1', text: 't' })) };
  const r = checkNoise({ labels: [{ ord: 0, noise: 'conversation' }, { ord: 1, noise: 'promo' }, { ord: 1, noise: 'other' }, { ord: 9, noise: 'promo' }] }, input);
  assert.deepEqual([...r.labels], [['10', 'conversation']]);
  assert.deepEqual(r.dropped, ['span 1 labelled twice', 'span 9 not in batch', 'span 2: no label', 'span 3: no label']);
});
test('noiseOnce labels spans, stores drops and call id, and caps a span that never gets a label at 3 calls', async () => {
  // isolated schema; one stream episode with 2 spans; run answers only ord 0
  const s1 = await noiseOnce(db, run);
  assert.deepEqual([s1.calls, s1.labelled, s1.dropped], [1, 1, 1]);
  assert.deepEqual((await db.query(`select ord, noise, noise_call_id is not null as traced from spans order by ord`)).rows,
    [{ ord: 0, noise: 'conversation', traced: true }, { ord: 1, noise: null, traced: false }]);
  await noiseOnce(db, run); await noiseOnce(db, run); await noiseOnce(db, run);
  assert.equal((await noiseOnce(db, run)).calls, 0, 'span 1 gave up after 3 calls');
  // a failed call (meta.error) also counts toward the 3
});
```

- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test test/noise.test.ts`. Expected: FAIL, because the module is missing.

- [ ] **Step 3: Implement `src/pipeline/noise.ts` and write `prompts/noise/v1.md`.** In the agent message, each span is one line, `[ord] (S4) text`. A span with no voice label is `[ord] text`. `store` runs `update spans set noise, noise_call_id` for each kept label, and `update llm_calls set dropped`.

- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test test/noise.test.ts test/agent.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** with `feat(streams): noise agent labels stream spans`.

### Task 3: Speaker identification

**Files:**
- Create: `src/pipeline/speaker.ts`, `prompts/speaker/v1.md` (a copy of `prompts/speakers/v1.md`), `test/speaker.test.ts`

**Interfaces:**
- Consumes: `personNames`, `namerDecision`, `isEvidenced`, `linkEntity`, `buildSchema`, `userMessage`, and `sessionSpeakers` from `src/speakers.ts`, plus `turnLines` from `src/poll.ts`. None of these changes, and the legacy `nameSpeakers` stays as it is.
- Produces:
  - `SPEAKER_PROMPT = 'v1'`
  - `speakerAgent(prompt?)`: id `speaker`, model `sonnet`. The subject is `{ kind: 'episode', id }`. Its store checks each proposal: the label is in the transcript, it is not a duplicate, and it passes `isEvidenced`. Otherwise it drops the proposal with the reason `label Sn: <why>`. It upserts the kept proposals into `stream_speakers` with `call_id`.
  - `nameStreamSpeakers(db, run?): Promise<{ calls: number; errors: number; named: number; cost_usd: number }>`. For each stream episode whose session has `named_seq < max(seq)`, it uses the same 600 s transcript and the same `namerDecision` skip as `nameSpeakers`. It advances `named_seq` **even after a failed call**, because the next call re-reads the last 10 minutes. This caps retries without a counter.
  - `speakerEntity(db, name: string, session: string, evidence: string): Promise<{ id: string; confidence: number } | null>`. The registry person from `linkEntity` gives 0.9. Otherwise a name of at least two words gives the existing or new `p:<slug>` with 0.7, where `slug = lowercased name, non-alphanumerics → '-'`. A single word gives null.
  - `assignSpeakers(db): Promise<{ assigned: number }>`. Code only: first it links `stream_speakers` rows with a null `entity_id` through `speakerEntity`. Then it sets `person_id`, `person_confidence`, `person_evidence` (the `stream_speakers.evidence`) and `person_call_id` on `conversation` spans that have a null `person_id` and whose `(session, voice_label)` is named with an entity.

- [ ] **Step 1: Write the failing tests** in `test/speaker.test.ts`.

```ts
test('speakerEntity links registry people, reuses one entity per full name, and skips first names', async () => {
  // registry: p:jerome-powell 'Jerome Powell' with alias 'Powell'
  assert.deepEqual(await speakerEntity(db, 'Jerome Powell', 'sA', 'I am Jerome Powell'), { id: 'p:jerome-powell', confidence: 0.9 });
  assert.deepEqual(await speakerEntity(db, 'Moritz Kramer', 'sA', "LBBW's chief economist, Moritz Kramer"), { id: 'p:moritz-kramer', confidence: 0.7 });
  assert.deepEqual(await speakerEntity(db, 'Moritz Kramer', 'sB', 'Moritz Kramer joins us'), { id: 'p:moritz-kramer', confidence: 0.7 });
  assert.equal((await db.query(`select count(*)::int n from entities where id = 'p:moritz-kramer'`)).rows[0].n, 1);
  assert.equal((await db.query(`select count(*)::int n from entity_aliases where entity_id = 'p:moritz-kramer'`)).rows[0].n, 0);
  assert.equal(await speakerEntity(db, 'Olivia', 'sA', 'Olivia, thanks'), null);
});
test('nameStreamSpeakers names voices through runAgent, drops unevidenced names, and assignSpeakers sets person_id on conversation spans', async () => {
  // one stream episode; segments: S1 "I'm Guy Johnson." S2 "Joining us is Moritz Kramer, chief economist at LBBW." S3 "Rates will fall."
  // spans: S1, S2, S3 labelled conversation; run proposes S1=Guy Johnson (evidence "I'm Guy Johnson."), S3=Moritz Kramer (evidence "made up")
  const r = await nameStreamSpeakers(db, run);
  assert.deepEqual([r.calls, r.named], [1, 1]);
  assert.deepEqual((await db.query(`select step, subject_kind, dropped from llm_calls`)).rows, [{ step: 'speaker', subject_kind: 'episode', dropped: ['label S3: evidence not in transcript'] }]);
  assert.equal((await nameStreamSpeakers(db, run)).calls, 0, 'no new segments, no call');
  await assignSpeakers(db);
  assert.deepEqual((await db.query(`select voice_label, person_id, person_confidence, person_evidence from spans where person_id is not null`)).rows,
    [{ voice_label: 'S1', person_id: 'p:guy-johnson', person_confidence: 0.7, person_evidence: "I'm Guy Johnson." }]);
  // a promo span by S1 keeps person_id null
});
```

- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test test/speaker.test.ts`. Expected: FAIL, because the module is missing.

- [ ] **Step 3: Implement `src/pipeline/speaker.ts`.**

- [ ] **Step 4: Run the tests and confirm they pass.** Run `node --test test/speaker.test.ts test/speakers.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** with `feat(streams): speaker stage sets span person with confidence and evidence`.

### Task 4: Stream windows through arguments and merge, and the wiring

**Files:**
- Create: `prompts/arguments/stream-v1.md`
- Modify: `src/pipeline/arguments.ts`, `src/pipeline/merge.ts`, `src/pipeline/run.ts`, `src/cli.ts`, `test/pipeline.test.ts`, `test/merge.test.ts`

**Interfaces:**
- Consumes: `buildStreamEpisodes`, `FINAL_SQL` (Task 1), `noiseOnce` (Task 2), and `nameStreamSpeakers` and `assignSpeakers` (Task 3).
- Produces:
  - `STREAM_PROMPT = 'stream-v1'` and `WINDOW_S = 180`.
  - `EpisodeInput.episode.kind` becomes `'article' | 'stream'`. Spans gain `voice_label?: string | null`, `person_id?: string | null` and `speaker?: string | null`. `speaker` is the `describe()` text from `stream_speakers`.
  - `argumentsMessage` prints stream spans as `[ord] (S4 = Guy Johnson, anchor) text`, and adds the `person_id` when there is one. Article output is unchanged; its existing test must still pass.
  - `mergeArguments` gets one more check: if a span's `person_id` is set, the evidence has attribution `primary`, and the speaker's `entity_id` is not null and differs from it, the evidence is dropped with `speaker X is not the voice of span N`.
  - The `arguments` store retracts earlier claims through the call's own subject (`select subject_kind, subject_id from llm_calls where id = $callId`), instead of a hard-coded `'episode'`.
  - `pendingWindows(db, limit): Promise<(EpisodeInput & { windowId: string })[]>`. Its buckets are `floor(t0 / WINDOW_S)` per stream episode, and `windowId` is `<episodeId>:<bucket>`. A bucket is ready when all of the following hold:
    - no span in it has `noise is null` with fewer than 3 noise calls;
    - a span with `t0 >= (bucket + 1) * WINDOW_S` exists, or the session matches `FINAL_SQL`;
    - it has no successful `arguments` call for `STREAM_PROMPT` and fewer than 3 calls in all.

    Its input is the bucket's `conversation` spans only, and a bucket with none is skipped with no call. Candidates are the spans' `span_mentions` plus their `person_id`s.
  - `pipelineOnce(db, { …, streams?: 'only' | boolean })`. The default `true` runs articles, then the stream stages in this order: episodes, noise, speaker names, `assignSpeakers`, windows. `'only'` skips articles. `PipelineSummary` gains `spans`, `noise` and `speakers` fields, each the matching stage summary.
  - The CLI's `pipeline --streams` passes `streams: 'only'`.

- [ ] **Step 1: Write the failing tests.** Add `test('stream session reaches claims: spans, noise, speakers, windows, idempotent')` to `test/pipeline.test.ts`. Its fake `run` branches on `req.schema` (`labels`, `speakers` or `claims`) and asserts the following:
  - the first `pipelineOnce(db, { run, streams: 'only' })` files one claim from the conversation span in bucket 0. Its `voices` edge goes from `p:guy-johnson`, and its evidence `said_at` is `started_at + t0`;
  - the promo span is not in the `arguments` call's `input`;
  - a second pass returns zero calls and zero filed;
  - a session with every `speaker` null still files a claim and makes no `speaker` call.

  Add to `test/merge.test.ts`: a primary evidence whose speaker differs from the span's `person_id` is dropped with `speaker p:x is not the voice of span 0`.

- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test test/pipeline.test.ts test/merge.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Write `prompts/arguments/stream-v1.md` from `arguments/v1.md`, with these changes:
  - the input is a transcript of speaker turns, not an article;
  - each turn's voice is its speaker, and the turn's text is that speaker's own words, so attribution is `primary`. An anchor relaying someone else's view is `reported`, with that person as the speaker when named;
  - drop the publication rule and the outlet rule;
  - add: "Speech-to-text may misspell names; copy quotes exactly as transcribed."

- [ ] **Step 4: Run the full suite and confirm it passes.** Run `pnpm test`. Expected: all tests pass.

- [ ] **Step 5: Commit** with `feat(streams): stream windows through arguments and merge`.

### Task 5: Monitor

**Files:**
- Modify: `web/lib/monitor.ts` (the `COUNTS` query only), `web/components/PipelineFlow.tsx` (the `streams`, `noise` and `speaker` specs, and the links `streams→noise`, `noise→speaker` and `speaker→entities`)

**Interfaces:**
- Produces new `totals` keys:
  - `sessions`;
  - `live_sessions` (not `FINAL_SQL`);
  - `segments`;
  - `stream_spans`;
  - `noise_labelled`;
  - `noise_pending` (null noise, fewer than 3 calls);
  - `conversation`;
  - `attributed` (conversation spans with a `person_id`);
  - `voiced` (conversation spans with a voice label);
  - `last_segment_at`, `last_noise_at`, `last_speaker_at` (epoch ms).

The three nodes become `tone: "live"`. A node turns `warn` when its stage has failed calls (`noise` or `speaker` calls with an error in the last 24 h, as `noise_errors_day` and `speaker_errors_day`). Each node's detail line is as follows:
- streams: `"{sessions} sessions · {segments} segments"`;
- noise: `"{conversation} of {stream_spans} conversation · {noise_pending} pending"`;
- speaker: `"{attributed} of {voiced} turns attributed"`.

Each link becomes `live(...)` with this label:
- `streams→noise`: `"{stream_spans} spans"`;
- `noise→speaker`: `"{conversation} conversation"`;
- `speaker→entities`: `"{attributed} attributed"`.

- [ ] **Step 1: Check the query.** Run the new `COUNTS` SQL with `psql fiber -f` (copy it to the scratchpad). Expected: one row, with every new key non-null.
- [ ] **Step 2: Type-check and test the web app.** Run `pnpm --dir web exec tsc --noEmit` and `pnpm --dir web test`, if that script exists. Expected: no errors.
- [ ] **Step 3: Check the page.** Load `/monitor` in the dev server. Expected: the three nodes are solid with live counts, and the other stages are unchanged.
- [ ] **Step 4: Commit** with `feat(monitor): streams, noise and speaker stages live`.

### Task 6: Real run and report

- [ ] **Step 1: Run the stream stages.** Run `node src/cli.ts migrate`, then `node src/cli.ts pipeline --once --streams`. The run covers the 4 existing Bloomberg sessions (2,068 segments).
- [ ] **Step 2: Record the numbers** under a "Run 2026-12-05" heading at the bottom of this plan:
  - spans, the noise label mix, the number of calls and the cost;
  - attributed / voiced;
  - windows, claims filed, drops grouped by reason;
  - 5 sampled claims with speaker and quote, each checked by eye against the transcript.

  Add the follow-ups found.
- [ ] **Step 3: Check the feed.** Run `curl localhost:3000/api/claims?limit=5`, or load `/feed`, and confirm the stream claims appear.
- [ ] **Step 4: Commit** with `docs(plan): phase 2 run numbers`.

## Run 2026-12-05

Run with `node src/cli.ts pipeline --once --streams` against the dev database. It covered the 4 Bloomberg sessions. Session `e9312807…` (21 segments) has no `started_at`, so it is skipped, which leaves 3 episodes.

| Stage | Result |
|---|---|
| Spans | 520 speaker turns from 2,068 segments |
| Noise | 15 Haiku calls, 0 errors, 0 drops, $0.03. Labels: 347 conversation, 90 promo, 45 replay, 20 other, 18 prompting |
| Speaker | 0 calls: the earlier `speakers` namer had already advanced `named_seq` on these sessions. `assignSpeakers` linked the 23 named voices: 18 people, all new entities (confidence 0.7). 180 of 325 voiced conversation turns are attributed |
| Arguments | 55 windows, 55 Sonnet calls, 0 errors, $0.79. 57 live claims, 36 `voices` edges. Drops: 2 × `target_time not after said_at` |
| Total | $0.82 |

I sampled 6 claims by hand (Moritz Kramer, Parmi Olson, Jonathan Tamari, and three news items read by hosts). Every quote is grounded in its turn. Each primary claim's `voices` edge matches the turn's `person_id`. Host-read news has no speaker and attribution `reported`.

### Follow-ups

- **`stream-v1` statements sometimes credit the broadcaster** ("per Bloomberg's host", "Bloomberg reports"). This is the same problem as the article v1 follow-up. Fix it in `stream-v2`.
- **Names that speech-to-text misspells become their own people** (`p:parmi-olson`). Phase 4 or the cleaning agent should merge them with `alias_of`.
- **Speaker names with titles** ("Dr. Lisa Cook") do not match the registry person. Strip the `TITLES` from `src/speakers.ts` in `speakerEntity`.
- **A noise outage of more than about 90 s makes the head span of each backlog give up for good.** The cap counts transport errors the same as bad answers. Count only answers toward the cap, or retry errors with backoff.
- **Two pipeline loops running at once can argue a window twice, or span the same segments twice.** Run one loop, or take a `pg_advisory_lock` per stage.
- **`pendingWindows` rescans every bucket of every stream episode on each pass.** Add a cursor or an index on `(episode_id, floor(t0/180))` once sessions run for days.
- **The latency target is designed for but not measured**, because no live stream ran during this work. Expected: about 180 s of window, plus one poll and two passes. Measure it on the next live session (`first_said_at` against claim `created_at`).
- **The legacy `speakers` command and the new `speaker` agent share `named_seq`.** Retire the legacy namer when plan item 8 removes signals.
