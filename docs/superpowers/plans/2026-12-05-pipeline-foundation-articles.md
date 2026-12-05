# Pipeline foundation and articles-to-feed Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Articles, RSS and CoinGecko news flow through spans, entity mentions and argument extraction into a knowledge graph of claims, get CoinGecko price moves, and are readable as a feed page and a JSON API.

**Architecture:** Postgres holds typed node tables (`episodes`, `spans`, `claims`, plus the existing `entities`) and one `edges` table with a closed set of relations. Each pipeline stage is code or an agent on `src/agent.ts`, idempotent through `llm_calls.subject_kind`/`subject_id`. The existing moves job switches from signals to claims.

**Tech Stack:** Node 26 native TypeScript, `node:test`, Postgres 16 via `pg`, Next.js 16 (`web/`), models through `src/llm.ts`.

**Spec:** `docs/superpowers/specs/2026-12-05-agent-pipeline-design.md` (build step 1 of 7, plus the graph foundation every later step uses).

## Global Constraints

- Postgres 16 with `pg_trgm` only. No pgvector, no graph database, no new hosted service.
- No new npm dependencies.
- Models only through `src/llm.ts` (`runClaude`). No embedding API.
- Code computes every number (prices, moves, times, counts). The model never writes one.
- Moves are labelled "move after", never "caused", and always shown next to a benchmark.
- An edge is never deleted; a wrong one gets `retracted_at`. A merged claim keeps its id.
- A draft that fails a check is dropped and logged, never repaired.
- A prompt file is never edited once calls exist for its version; changes go in a new `vN.md`.
- Tests run with `pnpm test` against `TEST_DATABASE_URL` (default `postgres://localhost:5432/fiber_test`), one file at a time (`--test-concurrency=1`).
- Work on branch `feat/agent-pipeline`, not `main`.

## Review Focus

1. **An article with no time, or a time of exactly 00:00:00 UTC.** It still reaches the feed, but gets no moves. Test in Task 6.
2. **A quote that spans two paragraphs.** It is not in either span, so that evidence is dropped. If it was the claim's only evidence, the claim is dropped too. Test in Task 5.
3. **A support or attack link that points at a dropped claim, at an unknown key, or at itself.** The link is dropped and the rest is stored. Test in Task 5.
4. **The same item polled again.** It yields no second episode and no duplicate spans. Test in Task 3.
5. **Curly quotes, HTML entities, or different whitespace between the quote and the article.** The quote is still grounded, because `isGrounded` normalizes both sides. Test in Task 5.

---

## File structure

| File | Responsibility |
|---|---|
| `db/migrations/017_graph.sql` | Graph tables, `claim_moves`, `llm_calls` subject columns, `topic` entity type. Replaces the uncommitted `017_claims.sql` |
| `src/agent.ts` | Agent core. `runAgent` takes a subject instead of an item id |
| `src/claim.ts` | Claim vocabulary (`TARGETS`, `STANCES`, `CERTAINTIES`, prediction types) and `checkPrediction` |
| `src/graph.ts` | Writes to the graph: `insertClaim`, `addEdge` |
| `src/pipeline/episodes.ts` | Stages 0, 1 and 4a for articles: episodes, spans, span mentions |
| `src/pipeline/arguments.ts` | Stage 4b agent: schema, message, parse |
| `src/pipeline/merge.ts` | Stage 5: pure checks that turn a draft into graph rows |
| `src/pipeline/run.ts` | `pipelineOnce`, the pending queries and the loop |
| `prompts/arguments/v1.md` | Argument extraction instructions |
| `src/moves.ts`, `src/move-math.ts` | Moves computed for claims instead of signals |
| `registry/entities.json`, `src/registry.ts` | Topic entities for the macro markets |
| `web/lib/claims.ts`, `web/app/api/claims/route.ts`, `web/app/api/claims/[id]/route.ts`, `web/app/feed/page.tsx` | Read API and feed page |

Removed: `src/desks.ts`, `prompts/desk/`, `test/desk.test.ts`, `db/migrations/017_claims.sql`.

---

### Task 1: Clear the desk work and lay the graph schema

**Files:**
- Delete: `src/desks.ts`, `test/desk.test.ts`, `db/migrations/017_claims.sql`
- Move: `prompts/desk/v1.md` to `prompts/arguments/v1.md`, as the starting draft for Task 4. No calls exist for that version yet, so editing it is allowed
- Create: `db/migrations/017_graph.sql`, `test/agent.test.ts`, `test/graph-schema.test.ts`
- Modify: `src/agent.ts`, `src/claim.ts`, `src/cli.ts` (remove the `desk` command), `test/claim.test.ts`

**Interfaces:**
- Produces:
  - `type Subject = { kind: 'item' | 'episode' | 'span' | 'pair'; id: string; itemId?: string | null }`
  - `runAgent<In, Out, R>(db: Db, agent: Agent<In, Out, R>, subject: Subject, input: In, run?: RunClaude): Promise<AgentRun<R>>`
  - `src/claim.ts` exports: `TARGETS`, `STANCES`, `CERTAINTIES`, `ATTRIBUTIONS`, `DIRECTIONS`, `UNITS`, the types `Prediction`, `Threshold`, `EntityId`, `EntityType`, `Target`, `Stance`, `Certainty` (each `(typeof X)[number]`), and `checkPrediction(p: Prediction | null, saidAt: string, types: Map<EntityId, EntityType>): string | null`.
  - `TARGETS = ['price', 'market-cap', 'volume', 'flows', 'supply', 'tvl', 'earnings', 'revenue', 'valuation', 'rates', 'inflation', 'growth', 'employment', 'policy', 'regulation', 'deal', 'launch', 'listing', 'hack', 'adoption'] as const`

- [ ] **Step 1: Reset the earlier 017 in local databases.** You are already on branch `feat/agent-pipeline`.

```bash
for d in fiber fiber_test; do psql $d -c "drop table if exists claim_resolutions, claims; delete from migrations where name = '017_claims.sql'; alter table entities drop constraint entities_type_check; alter table entities add constraint entities_type_check check (type in ('asset','person','org'));"; done
mkdir -p prompts/arguments && mv prompts/desk/v1.md prompts/arguments/v1.md
rm -f db/migrations/017_claims.sql src/desks.ts test/desk.test.ts; rm -rf prompts/desk
```

Expected: both databases print `DROP TABLE`, `DELETE 1` (or `DELETE 0`), `ALTER TABLE` twice. None of these files was ever committed, so nothing is lost from git.

- [ ] **Step 2: Write the failing schema test** in `test/graph-schema.test.ts`. Use the per-schema isolation from `test/moves-job.test.ts`, which creates a schema named with `process.pid` and sets `search_path`.

```ts
test('graph schema enforces relations, single active edges and claim status', async () => {
  // after migrate(db), with one source, one item, one asset entity 'cg:solana'
  // and one topic entity 't:rates' (type 'topic', meta {"market":"rates"}):
  const ep = await db.query(`insert into episodes (source_id, kind, url, title, published_at) values ('s','article','u','t',now()) returning id`);
  await db.query(`insert into episode_items (episode_id, item_id) values ($1, 'i1')`, [ep.rows[0].id]);
  await assert.rejects(() => db.query(`insert into episode_items (episode_id, item_id) values ($1, 'i1')`, [ep.rows[0].id]), /episode_items_item_id_key|duplicate key/);
  const span = await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, said_at) values ($1, 0, 'x', 0, 1, now()) returning id`, [ep.rows[0].id]);
  const c = await db.query(`insert into claims (statement, stance, certainty, first_said_at) values ('s','bullish','certain',now()) returning id, status`);
  assert.equal(c.rows[0].status, 'live');
  await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'about','entity','cg:solana')`, [c.rows[0].id]);
  await assert.rejects(() => db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'about','entity','cg:solana')`, [c.rows[0].id]), /edges_active/);
  await db.query(`update edges set retracted_at = now()`);
  await db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'about','entity','cg:solana')`, [c.rows[0].id]);
  await assert.rejects(() => db.query(`insert into edges (src_kind, src_id, rel, dst_kind, dst_id) values ('claim',$1,'likes','entity','x')`, [c.rows[0].id]), /edges_rel_check/);
  await assert.rejects(() => db.query(`update claims set status = 'gone'`), /claims_status_check/);
  await assert.rejects(() => db.query(`update spans set noise = 'spam' where id = $1`, [span.rows[0].id]), /spans_noise_check/);
});
```

- [ ] **Step 3: Run it and confirm it fails**

Run: `node --test test/graph-schema.test.ts`
Expected: FAIL with `relation "episodes" does not exist`.

- [ ] **Step 4: Write `db/migrations/017_graph.sql`**

The migration contains:
- the `topic` entity type, as in the removed 017;
- `episodes`: `id bigserial`, `source_id` references sources, `kind` check (`stream`, `article`, `post`), `url`, `title`, `published_at` nullable, `stream_session_id` nullable, `created_at`;
- `episode_items`: `episode_id`, `item_id` unique;
- `spans`: `id bigserial`, `episode_id`, `ord int`, `text`, `char_start int`, `char_end int`, `t0`/`t1` double nullable, `said_at timestamptz not null`, `voice_label`, `person_id` references entities, `noise` nullable check (`conversation`, `promo`, `prompting`, `replay`, `other`), unique (`episode_id`, `ord`);
- `span_mentions`: `span_id`, `entity_id`, `alias`, pk (`span_id`, `entity_id`);
- `claims`: `id bigserial`, `statement text not null`, `stance` check (`bullish`, `bearish`, `neutral`), `certainty` check (`certain`, `likely`, `possible`), `condition`, `target`, `prediction jsonb` check type in (`price`, `event`), `target_time date`, `first_said_at timestamptz not null`, `status text not null default 'live'` check (`live`, `merged`, `retracted`), `call_id` references `llm_calls`, `created_at`;
- `edges`: `id bigserial`, `src_kind`, `src_id text`, `rel` check (`voices`, `supports`, `attacks`, `about`, `refers_to`, `evidenced_by`, `same_as`, `re_report_of`, `alias_of`), `dst_kind`, `dst_id text`, `confidence real`, `meta jsonb not null default '{}'`, `call_id`, `created_at`, `retracted_at`; unique index `edges_active` on (`src_kind`, `src_id`, `rel`, `dst_kind`, `dst_id`) where `retracted_at is null`, plus indexes on (`dst_kind`, `dst_id`, `rel`) and (`src_kind`, `src_id`, `rel`);
- `claim_moves`: the columns of `signal_moves`, including `via` from migration 013, keyed by `claim_id` references claims;
- `alter table llm_calls add column subject_kind text, add column subject_id text`, with an index on (`step`, `subject_kind`, `subject_id`, `prompt_version`);
- `create extension if not exists pg_trgm`, used by later plans.

- [ ] **Step 5: Run the schema test and confirm it passes**

Run: `node --test test/graph-schema.test.ts`
Expected: PASS.

- [ ] **Step 6: Write the failing agent-core test** in `test/agent.test.ts`. It ports the three agent behaviors that `test/desk.test.ts` covered. Use a minimal `Agent<string, string[], number>` whose `store` inserts a row into a table per output string and returns the count.

```ts
// The test agent's store inserts each output string into a table agent_rows(v text), created in the test's isolated schema (not a temp table: runAgent uses its own pooled connection), and throws when it
// reaches 'BREAK', after it has already inserted the strings before it.
test('runAgent records the subject, stores answer and call atomically, and logs failures once', async () => {
  const ok = await runAgent(db, agent, { kind: 'episode', id: '7' }, 'in', async () => ({ output: { rows: ['a', 'b'] }, meta: meta() }));
  assert.equal(ok.result, 2);
  assert.deepEqual((await db.query(`select step, subject_kind, subject_id, item_id, error from llm_calls where id = $1`, [ok.callId])).rows,
    [{ step: 'test-agent', subject_kind: 'episode', subject_id: '7', item_id: null, error: null }]);
  const failed = await runAgent(db, agent, { kind: 'episode', id: '8' }, 'in', async () => ({ output: null, meta: meta('rate limited') }));
  assert.equal(failed.error, 'rate limited');
  const bad = await runAgent(db, agent, { kind: 'episode', id: '9' }, 'in', async () => ({ output: { nope: 1 }, meta: meta() }));
  assert.match(bad.error!, /^bad answer: /);
  const rolled = await runAgent(db, agent, { kind: 'episode', id: '10' }, 'in', async () => ({ output: { rows: ['ok', 'BREAK'] }, meta: meta() }));
  assert.match(rolled.error!, /^store failed: /);
  assert.equal((await db.query(`select count(*)::int n from agent_rows where v = 'ok'`)).rows[0].n, 0, 'the rolled-back store left no rows');
  assert.equal((await db.query(`select count(*)::int n from agent_rows`)).rows[0].n, 2);
  assert.equal((await db.query(`select count(*)::int n from llm_calls where subject_id = '10'`)).rows[0].n, 1);
});
```

- [ ] **Step 7: Run it and confirm it fails**

Run: `node --test test/agent.test.ts`
Expected: FAIL, because `subject_kind` is null (`runAgent` still takes an item id).

- [ ] **Step 8: Change `runAgent` to take a `Subject`.** It writes `subject_kind`, `subject_id`, and `item_id = subject.itemId ?? null`. The rest of the body is unchanged.

- [ ] **Step 9: Rewrite `src/claim.ts`.** `EntityType` stays `'asset' | 'person' | 'org' | 'topic'`. Keep the vocabulary constants and the `Prediction`, `Threshold` and `EntityId` types. Add `TARGETS` as in Interfaces. Replace `checkDraft`, `ClaimDraft`, `Claim`, `DeskContext` and `draftSchema` with `checkPrediction`. It returns `'price prediction on non-asset <id>'` when a price prediction's asset is not of type `asset`, and `'target_time not after said_at'` when `target_time` is not strictly after `saidAt`. Otherwise it returns `null`. Rewrite `test/claim.test.ts` to cover exactly those two messages and the `null` case with the SpaceX fixture values, and delete its database test (Task 5 covers storage).

- [ ] **Step 10: Remove the `desk` command and its import from `src/cli.ts`, then run the whole suite**

Run: `pnpm test`
Expected: all pass, with no references to `desks.ts` left (`grep -rn "desks" src test` prints nothing).

- [ ] **Step 11: Commit**

```bash
git add -A db/migrations src/agent.ts src/claim.ts src/cli.ts test/agent.test.ts test/graph-schema.test.ts test/claim.test.ts
git commit -m "feat: graph schema and subject-keyed agent runs; drop beat desks"
```

---

### Task 2: Topic entities for the macro markets

**Files:**
- Modify: `registry/entities.json`, `src/registry.ts:10` (`type` adds `'topic'`), `test/registry.test.ts`

**Interfaces:**
- Produces: eight topic entities `t:rates`, `t:inflation`, `t:equities`, `t:credit`, `t:usd`, `t:oil`, `t:labor`, `t:liquidity`, each with `meta.market` equal to the key `moveTargets` in `src/move-math.ts` already maps. Task 6 reads `meta->>'market'`.

- [ ] **Step 1: Write the failing test** in `test/registry.test.ts`. Export `loadHandWritten` from `src/registry.ts` if it is not already exported.

```ts
test('every macro market has one topic entity whose market key maps to crypto proxies', async () => {
  const topics = (await loadHandWritten()).filter((e) => e.type === 'topic');
  assert.deepEqual(topics.map((t) => t.meta.market).sort(), [...MACRO_MARKETS].sort());
  for (const t of topics) assert.ok(moveTargets([t.meta.market as string]).length > 0, `${t.id} has proxies`);
  assert.ok(topics.every((t) => t.id === `t:${t.meta.market}` && (t.aliases.word_ci?.length ?? 0) >= 2));
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test test/registry.test.ts`
Expected: FAIL, with an empty array compared against the eight markets.

- [ ] **Step 3: Add the eight entries to `registry/entities.json`**, each with `type: "topic"`, a display name, and at least two `word_ci` aliases. For example, `t:rates` gets `"interest rates"`, `"rate cut"`, `"rate hike"` and `"Fed funds rate"`. `t:labor` gets `"jobs report"`, `"payrolls"` and `"unemployment rate"`. Then add `'topic'` to `Entity['type']`.

- [ ] **Step 4: Run it and confirm it passes**

Run: `node --test test/registry.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add registry/entities.json src/registry.ts test/registry.test.ts
git commit -m "feat(registry): macro markets as topic entities"
```

---

### Task 3: Article episodes, spans and mentions (stages 0, 1, 4a)

**Files:**
- Create: `src/pipeline/episodes.ts`, `test/episodes.test.ts`

**Interfaces:**
- Consumes: `buildMatcher`, `Matcher` from `src/triage.ts`; `loadAliases` from `src/poll.ts`, which must be exported if it isn't already.
- Produces:
  - `type SpanText = { ord: number; text: string; char_start: number; char_end: number }`
  - `articleSpans(title: string, text: string): SpanText[]`
  - `MAX_SPANS = 40`
  - `buildArticleEpisodes(db: Db, opts?: { limit?: number | null }): Promise<{ episodes: number; spans: number }>`

- [ ] **Step 1: Write the failing tests**

```ts
test('articleSpans: title is span 0, then paragraphs, long ones split at sentence ends, offsets index the joined text', () => {
  const long = 'One. '.repeat(150).trim();
  const spans = articleSpans('Fed holds', 'First para.\n\nSecond para.\n\n' + long);
  const joined = 'Fed holds\n\nFirst para.\n\nSecond para.\n\n' + long;
  assert.deepEqual(spans.slice(0, 3).map((s) => s.text), ['Fed holds', 'First para.', 'Second para.']);
  for (const s of spans) assert.equal(joined.slice(s.char_start, s.char_end), s.text);
  assert.ok(spans.slice(3).every((s) => s.text.length <= 600 && s.text.endsWith('.')));
  assert.equal(articleSpans('t', 'x\n\n'.repeat(100)).length, MAX_SPANS);
});

test('buildArticleEpisodes makes one episode per triaged-in article, is idempotent, and records mentions per span', async () => {
  // items: 'a1' rss triaged in, published 2026-12-01T10:00:00Z, title 'Markets update' (it matches no alias), body "Powell said rate cut ahead.\n\nSOL rallied.";
  // 'a2' triaged out; 'a3' story_of = 'a1'; 'w1' a stream window item; source kind 'treasury' item 't1'.
  // Entities with aliases: p:powell (person) "Powell", t:rates (topic) "rate cut", cg:solana (asset) "SOL".
  // Task 5 reuses this fixture.
  assert.deepEqual(await buildArticleEpisodes(db), { episodes: 1, spans: 3 });
  assert.deepEqual(await buildArticleEpisodes(db), { episodes: 0, spans: 0 });
  const rows = (await db.query(`select s.ord, array_agg(m.entity_id order by m.entity_id) ids from spans s join span_mentions m on m.span_id = s.id group by s.ord order by s.ord`)).rows;
  assert.deepEqual(rows, [{ ord: 1, ids: ['p:powell', 't:rates'] }, { ord: 2, ids: ['cg:solana'] }]);
  assert.equal((await db.query(`select said_at from spans limit 1`)).rows[0].said_at.toISOString(), '2026-12-01T10:00:00.000Z');
});
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `node --test test/episodes.test.ts`
Expected: FAIL with `Cannot find module '../src/pipeline/episodes.ts'`.

- [ ] **Step 3: Implement `articleSpans` and `buildArticleEpisodes`**

- The text is `coalesce(article_text, body)`.
- Paragraphs split on `/\n\s*\n/`.
- A paragraph over 600 characters is cut at the last `. `, `! ` or `? ` before 600, or at 600 if there is none.
- Empty paragraphs are skipped.
- Spans are capped at `MAX_SPANS`. Mark the cap with a `ponytail:` comment naming its ceiling: long reports lose their tail, so raise the cap or window the episode if eval shows missed claims.

`buildArticleEpisodes` picks items where all of these hold:
- `triage = 'in'`, `story_of is null`, `stream_session_id is null`;
- the source kind is in (`rss`, `coingecko`);
- the item is not in `episode_items`.

It inserts the episode, its `episode_items` row and its spans in one transaction per item. `said_at` is `coalesce(published_at, ingested_at)`. The matcher from `buildMatcher(await loadAliases(db))` runs per span into `span_mentions`.

- [ ] **Step 4: Run them and confirm they pass**

Run: `node --test test/episodes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/pipeline/episodes.ts src/poll.ts test/episodes.test.ts
git commit -m "feat(pipeline): article episodes, spans and span mentions"
```

---

### Task 4: Argument extraction agent (stage 4b)

**Files:**
- Create: `src/pipeline/arguments.ts`, `prompts/arguments/v1.md`, `test/arguments.test.ts`

**Interfaces:**
- Consumes: `Agent`, `loadPrompt` from `src/agent.ts`; the vocabularies from `src/claim.ts`.
- Produces:
  - `type Candidate = { id: EntityId; name: string; type: EntityType }`
  - `type EpisodeInput = { episode: { id: string; source_id: string; kind: 'article'; title: string; url: string; published_at: Date }; spans: (SpanText & { id: string; said_at: Date })[]; candidates: Candidate[] }`
  - `type EvidenceDraft = { span: number; quote: string; attribution: 'primary' | 'reported'; speaker: { entity_id: EntityId | null; name: string | null; role: string | null } }`
  - `type ClaimDraft = { key: string; statement: string; stance: Stance; certainty: Certainty; condition: string | null; target: Target | null; prediction: Prediction | null; about: EntityId[]; evidence: EvidenceDraft[] }`
  - `type LinkDraft = { from: string; rel: 'supports' | 'attacks'; to: string }`
  - `type ArgumentsDraft = { claims: ClaimDraft[]; links: LinkDraft[] }`
  - `ARGUMENTS_PROMPT = 'v1'`
  - `argumentsSchema(): object`
  - `argumentsMessage(input: EpisodeInput): string`
  - `parseArguments(output: unknown): ArgumentsDraft` (throws `Error('no claims array')` or `Error('no links array')`)

- [ ] **Step 1: Write the failing tests**

```ts
test('argumentsMessage numbers spans by ord and lists candidates', () => {
  const msg = argumentsMessage(fixture);
  assert.ok(msg.includes('Published: 2026-12-01T10:00:00.000Z'));
  assert.ok(msg.includes('[1] Powell said a rate cut is coming in March.'));
  assert.ok(msg.includes('- t:rates | Interest rates | topic'));
});

test('argumentsSchema closes targets and relations; parseArguments rejects missing arrays', () => {
  const s = argumentsSchema() as any;
  assert.deepEqual(s.properties.links.items.properties.rel.enum, ['supports', 'attacks']);
  assert.deepEqual(s.properties.claims.items.properties.target.anyOf[0].enum, [...TARGETS]);
  assert.throws(() => parseArguments({ claims: [] }), /no links array/);
  assert.deepEqual(parseArguments({ claims: [], links: [] }), { claims: [], links: [] });
});
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `node --test test/arguments.test.ts`
Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement the schema, the message, the parse function, and `prompts/arguments/v1.md`**

The schema has the same shape as the types in Interfaces. `additionalProperties` is false everywhere and every field is required, as in the removed `draftSchema`, and the prediction keeps its two branches (`price` with `asset`, `event` with `resolves_if`).

The message has these lines, in order:
1. `Source:`
2. `Published:` (ISO)
3. `Title:`
4. `Spans:`, then one `[ord] text` line per span
5. `Candidate entities:`, then one `- id | name | type` line per candidate

The prompt starts from `prompts/desk/v1.md` as it stood in git before Task 1 (`git show HEAD~1:prompts/desk/v1.md`), with these changes:
- Remove the beat sentence.
- Each claim cites one or more spans as evidence by `[ord]`. A quote must come from inside its cited span.
- A premise or counterclaim is filed as its own claim and linked with `supports` or `attacks` to the claim it argues for or against, using the claims' `key` values (`c1`, `c2`, ...).
- `about` lists the candidate ids the claim concerns: every one, not only the subject.
- The rule for who speaks in an article is copied from the spec's section "Who speaks in an article".

- [ ] **Step 4: Run them and confirm they pass**

Run: `node --test test/arguments.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/pipeline/arguments.ts prompts/arguments/v1.md test/arguments.test.ts
git commit -m "feat(pipeline): argument extraction agent schema, message and prompt"
```

---

### Task 5: Merge and check, graph writes, and the pipeline loop (stage 5)

**Files:**
- Create: `src/pipeline/merge.ts`, `src/graph.ts`, `src/pipeline/run.ts`, `test/merge.test.ts`, `test/pipeline.test.ts`
- Modify: `src/cli.ts` (add `pipeline`)

**Interfaces:**
- Consumes: `isGrounded` from `src/extract.ts`; `checkPrediction`; Task 4 types; `runAgent`.
- Produces:
  - `type ReadyClaim = { key: string; statement: string; stance: Stance; certainty: Certainty; condition: string | null; target: Target | null; prediction: Prediction | null; first_said_at: Date; about: EntityId[]; evidence: (EvidenceDraft & { span_id: string })[] }`
  - `mergeArguments(draft: ArgumentsDraft, input: EpisodeInput): { claims: ReadyClaim[]; links: LinkDraft[]; dropped: string[] }`
  - `insertClaim(tx: pg.PoolClient, c: ReadyClaim, callId: string): Promise<string>`, which writes the claim row and its `about`, `evidenced_by` and `voices` edges and returns the claim id
  - `RELS = ['voices', 'supports', 'attacks', 'about', 'refers_to', 'evidenced_by', 'same_as', 're_report_of', 'alias_of'] as const` and `type Rel = (typeof RELS)[number]`, both in `src/graph.ts`
  - `addEdge(tx: pg.PoolClient, e: { src_kind: string; src_id: string; rel: Rel; dst_kind: string; dst_id: string; meta?: object; call_id?: string | null; confidence?: number | null }): Promise<void>`, which uses `on conflict do nothing` against `edges_active`
  - `argumentsAgent(version?: string): Promise<Agent<EpisodeInput, ArgumentsDraft, { filed: number; links: number; dropped: string[] }>>`, with id `'arguments'`
  - `pipelineOnce(db: Db, opts?: { limit?: number | null; run?: RunClaude; version?: string }): Promise<{ episodes: number; calls: number; errors: number; filed: number; dropped: number; cost_usd: number }>`

The rules for `mergeArguments` are the algorithm. They are not determined by the signature, so here they are in order:
1. An evidence item whose `span` is not an ord in `input.spans` is dropped: `span <n> not in episode`.
2. An evidence item whose quote is not grounded in that span's text (`isGrounded(quote, '', span.text)`) is dropped: `quote not in span <n>`.
3. An evidence item whose `speaker.entity_id` is not a candidate of type `person` or `org` is dropped: `speaker <id> is not a candidate person or org`.
4. `about` is filtered to candidate ids. A claim left with no `about`, or with no evidence, is dropped: `claim <key>: no entity` or `claim <key>: no evidence`.
5. `target` must be in `TARGETS` or null. `checkPrediction(prediction, earliest said_at, types)` must return null. Otherwise the claim is dropped with that reason.
6. `first_said_at` is the minimum `said_at` of the remaining evidence spans.
7. A link is kept only when both keys belong to kept claims and `from !== to`. Otherwise: `link <from>-><to> dropped`.

- [ ] **Step 1: Write the failing merge tests** in `test/merge.test.ts`. The fixture has span 1 `“Powell said a rate cut is coming in March,” the report said.` and span 2 `SOL rallied 5% after.`.

```ts
test('mergeArguments keeps grounded evidence, drops each broken part with a reason', () => {
  const out = mergeArguments({
    claims: [
      claim('c1', { about: ['t:rates'], evidence: [ev(1, 'Powell said a rate cut is coming in March'), ev(2, 'rate cut is coming')] }),
      claim('c2', { about: ['cg:solana'], evidence: [ev(2, 'SOL rallied 5%')] }),
      claim('c3', { about: ['o:nobody'], evidence: [ev(2, 'SOL rallied')] }),
      claim('c4', { about: ['cg:solana'], evidence: [ev(1, 'coming in March,” the report said. SOL rallied')] }),
    ],
    links: [{ from: 'c2', rel: 'supports', to: 'c1' }, { from: 'c3', rel: 'attacks', to: 'c1' }, { from: 'c1', rel: 'supports', to: 'c1' }, { from: 'c9', rel: 'supports', to: 'c1' }],
  }, fixture);
  assert.deepEqual(out.claims.map((c) => [c.key, c.evidence.map((e) => e.span)]), [['c1', [1]], ['c2', [2]]]);
  assert.deepEqual(out.links, [{ from: 'c2', rel: 'supports', to: 'c1' }]);
  assert.deepEqual(out.dropped, [
    'quote not in span 2', 'claim c3: no entity', 'quote not in span 1', 'claim c4: no evidence',
    'link c3->c1 dropped', 'link c1->c1 dropped', 'link c9->c1 dropped',
  ]);
});
```

In the first claim, the quote with straight quotes must match the curly-quoted span text. That is the Review Focus 5 case.

- [ ] **Step 2: Run them and confirm they fail**

Run: `node --test test/merge.test.ts`
Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement `mergeArguments`** following the rules above. Each reason string is exactly as written there.

- [ ] **Step 4: Run them and confirm they pass**

Run: `node --test test/merge.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing pipeline test** in `test/pipeline.test.ts`. It uses the Task 3 fixture and a fake `run` that returns:
  - `c1`: about `t:rates`, evidence span 1, quote `Powell said rate cut ahead`, speaker `p:powell`, attribution `reported`.
  - `c2`: about `cg:solana`, evidence span 2, quote `SOL rallied`, no speaker.
  - One link, `c2` supports `c1`.
  - The meta has `cost_usd: 0.01`.

```ts
test('pipelineOnce builds episodes, files claims with edges, and is idempotent', async () => {
  assert.deepEqual(await pipelineOnce(db, { run }), { episodes: 1, calls: 1, errors: 0, filed: 2, dropped: 0, cost_usd: 0.01 });
  assert.deepEqual(await pipelineOnce(db, { run }), { episodes: 0, calls: 0, errors: 0, filed: 0, dropped: 0, cost_usd: 0 });
  const edges = (await db.query(`select rel, src_kind, dst_kind, meta->>'quote' as quote from edges order by rel, dst_id`)).rows;
  assert.deepEqual(edges.map((e) => e.rel), ['about', 'about', 'evidenced_by', 'evidenced_by', 'supports', 'voices']);
  assert.equal(edges.find((e) => e.rel === 'voices').src_kind, 'entity');
  assert.deepEqual((await db.query(`select step, subject_kind, prompt_version from llm_calls`)).rows, [{ step: 'arguments', subject_kind: 'episode', prompt_version: 'v1' }]);
});
```

- [ ] **Step 6: Run it and confirm it fails**

Run: `node --test test/pipeline.test.ts`
Expected: FAIL with a module-not-found error.

- [ ] **Step 7: Implement `src/graph.ts`, `argumentsAgent`, `pipelineOnce` and the CLI command**

`argumentsAgent.store` calls `mergeArguments`, `insertClaim` per kept claim, and then `addEdge` per link (claim to claim, mapped through the inserted ids). The `evidenced_by` edge carries `meta` `{ quote, attribution, speaker_name, speaker_role }`. One `voices` edge goes from each distinct speaker entity to the claim.

The pending query for `pipelineOnce` selects episodes of kind `article` that have spans and either:
- no `llm_calls` row where `step = 'arguments'`, `subject_kind = 'episode'`, `subject_id = episode id`, `prompt_version = version` and `error is null`;
- or fewer than 3 such rows in total.

The candidates are the distinct entities in `span_mentions` for the episode. `pipelineOnce` runs `buildArticleEpisodes` first, then the agent per pending episode, and prints one line per episode in the format the removed `desksOnce` used.

The command is `pnpm fiber pipeline [--once] [--limit N] [--prompt vN]`, with a loop every 30 s without `--once`. Add it to the usage line.

- [ ] **Step 8: Run it and the full suite, and confirm they pass**

Run: `node --test test/pipeline.test.ts && pnpm test`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add src/pipeline/merge.ts src/pipeline/run.ts src/graph.ts src/cli.ts test/merge.test.ts test/pipeline.test.ts
git commit -m "feat(pipeline): merge checks, graph writes and the pipeline command"
```

---

### Task 6: Moves for claims

**Files:**
- Modify: `src/moves.ts`, `src/move-math.ts`, `test/moves-job.test.ts`, and any test that imports `claimTime`

**Interfaces:**
- Consumes: `claims`, `edges`, `entities.meta->>'market'` (Task 2), `claim_moves` (Task 1).
- Produces:
  - `claimStart(kind: 'stream' | 'article' | 'post', firstSaidAt: Date): number | null`
  - `elapsedWindows(kind: 'stream' | 'article' | 'post', start: number | null, now: number)`
  - `computeMoves(db, now?, backfill?)`, with the same signature, now writing `claim_moves`

- [ ] **Step 1: Rewrite `test/moves-job.test.ts` against claims and confirm it fails.** Keep its fetch stub and its schema isolation. Seed four live claims, each with an `evidenced_by` edge to a span of an article episode:
  - `timed`: `about` edge to `cg:solana`, `first_said_at` `2025-01-02T10:00:00Z`.
  - `macro`: `about` edge to `t:rates`, same time.
  - `midnight`: `about` edge to `cg:solana`, `first_said_at` `2025-01-02T00:00:00Z`.
  - `retracted`: an `about` edge to `cg:solana` with `retracted_at` set.

```ts
const moves = (await db.query(`select c.statement, m.target, m."window", m.via from claim_moves m join claims c on c.id = m.claim_id order by 1, 2`)).rows;
assert.deepEqual(moves, [
  { statement: 'macro', target: 'cat:solana-ecosystem', window: '1h', via: 'rates' },
  { statement: 'macro', target: 'coin:bitcoin', window: '1h', via: 'rates' },
  { statement: 'macro', target: 'coin:solana', window: '1h', via: 'rates' },
  { statement: 'timed', target: 'coin:solana', window: '1h', via: null },
]);
assert.equal((await computeMoves(db, now)).saved, 0, 'once per window');
```

Run: `node --test test/moves-job.test.ts`
Expected: FAIL with `relation "signal_moves"`, or zero claim moves.

- [ ] **Step 2: Switch `src/moves.ts` to claims**

Replace `loadSignals` with `loadClaims`:
- linked targets are `'coin:' || meta->>'coingecko_id'` for active `about` edges to asset entities;
- macro tags are `meta->>'market'` for active `about` edges to topic entities;
- the kind is the episode kind of the claim's earliest evidence span;
- `start` is `claimStart(kind, first_said_at)`.

For `article` and `post`, `claimStart` returns null at exactly 00:00:00 UTC. That rule moves here from `claimTime`.

The insert goes into `claim_moves`. Its guard keeps the write only if the `about` edge still exists and `retracted_at is null`.

Delete `claimTime` and the stream-turn parsing in `src/move-math.ts`. Claims carry `first_said_at`, so nothing else calls them. Delete their tests, then check with `grep -rn claimTime src test web`.

- [ ] **Step 3: Run it and the full suite, and confirm they pass**

Run: `node --test test/moves-job.test.ts && pnpm test`
Expected: PASS. The `retracted` and `midnight` claims have no moves.

- [ ] **Step 4: Commit**

```bash
git add src/moves.ts src/move-math.ts test/
git commit -m "feat(moves): price moves after claims, with macro proxies through topic entities"
```

---

### Task 7: Claims API and feed page

**Files:**
- Create: `web/lib/claims.ts`, `web/lib/claims.test.ts`, `web/app/api/claims/route.ts`, `web/app/api/claims/[id]/route.ts`, `web/app/feed/page.tsx`

**Interfaces:**
- Consumes: the `pool` from `web/lib/db.ts`; the tables from Task 1.
- Produces:
  - `SCHEMA_VERSION = 1`
  - `type ClaimView = { id: string; statement: string; stance: string; certainty: string; condition: string | null; target: string | null; prediction: unknown; target_time: string | null; first_said_at: string; status: 'live' | 'merged' | 'retracted'; merged_into: string | null; speakers: { entity_id: string | null; name: string }[]; voices: number; entities: { id: string; name: string; type: string }[]; evidence: { span_id: string; quote: string; attribution: string; said_at: string; episode: { id: string; kind: string; source_id: string; title: string; url: string } }[]; supports: string[]; attacks: string[]; moves: { target: string; window: string; pct_move: number; benchmark: string; benchmark_pct: number; via: string | null }[] }`
  - `listClaims(q: { cursor?: string | null; limit?: number; db?: pg.Pool }): Promise<{ schema_version: 1; claims: ClaimView[]; next_cursor: string | null }>`, which returns live claims ordered by `first_said_at desc, id desc`, with the cursor `"<iso>|<id>"` and a default limit of 50 (at most 200)
  - `getClaim(id: string, db?): Promise<{ schema_version: 1; claim: ClaimView } | null>`, which follows `same_as` to the live claim when the requested one is merged and sets `merged_into` on the result

- [ ] **Step 1: Write the failing test** in `web/lib/claims.test.ts`. It runs `migrate` from `../../src/db/migrate.ts` on the test database and seeds two claims, one merged into the other with a `same_as` edge.

```ts
test('listClaims shapes claims with evidence, speakers and links; getClaim follows merges', async () => {
  const page = await listClaims({ db, limit: 1 });
  assert.equal(page.schema_version, 1);
  assert.equal(page.claims.length, 1);
  assert.deepEqual(page.claims[0].speakers, [{ entity_id: 'p:powell', name: 'Jerome Powell' }]);
  assert.equal(page.claims[0].evidence[0].episode.url, 'https://example.com/a1');
  assert.equal(page.next_cursor, null, 'the merged claim is not listed');
  const merged = await getClaim(mergedId, db);
  assert.equal(merged!.claim.id, liveId);
  assert.equal(merged!.claim.merged_into, liveId);
  assert.equal(await getClaim('999999', db), null);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd web && node --test lib/claims.test.ts`
Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement `web/lib/claims.ts` and the two routes.** The routes are `export const dynamic = 'force-dynamic'`, with `GET` returning `Response.json(...)` and 404 JSON `{ error: 'not found' }` for an unknown id. Speakers come from `voices` edges, falling back to `evidenced_by.meta.speaker_name` when no edge exists. `voices` is the count of distinct speakers.

- [ ] **Step 4: Run it and confirm it passes**

Run: `cd web && node --test lib/claims.test.ts`
Expected: PASS.

- [ ] **Step 5: Build `web/app/feed/page.tsx`**, a server component that calls `listClaims`. Each row shows:
  - the statement;
  - speakers, with "said by N people" when there is more than one;
  - entity chips;
  - stance;
  - the first evidence quote, linked to its episode URL;
  - "supports" and "attacks" counts;
  - the moves as `coin:solana +1.2% vs BTC +0.4% · 1h after`.

  Use the existing design tokens in `web/app/globals.css`. Data is attributed to CoinGecko under the moves.

- [ ] **Step 6: Prove it on the real surface.** Run `pnpm fiber pipeline --once --limit 20` and `pnpm fiber moves --backfill` against the dev database, then `pnpm web`. Open `http://localhost:3100/feed` and `http://localhost:3100/api/claims?limit=5` with the preview tools and take a screenshot of each.
Expected: the feed lists claims with quotes and links, and the API returns `schema_version: 1` with the same claims.

- [ ] **Step 7: Commit**

```bash
git add web/lib/claims.ts web/lib/claims.test.ts web/app/api/claims web/app/feed
git commit -m "feat(web): claims API for agents and the claims feed page"
```

---

## After this plan

Each item below gets its own plan, written when the one before it works, in the spec's build order:

1. Streams: stream episodes and spans, noise removal, speaker identification.
2. Resolution across sources: the same-claim rule, `pg_trgm` candidates, the `resolve` agent, events and `refers_to`.
3. Identity memory: voiceprints returned by the speech service, `voiceprints`, alias handling.
4. Review agent and per-stage labeled sets.
5. Cleaning agent, typed edits, and `revisions`.
6. Working memory: `memories`, lessons in context, `agent_state`.
7. CoinGecko public-treasury changes as claims, with statements written by code (replacing treasury signals).
8. Removing `signals`, `extract`, `classify`, `signal_moves` and the old news pages, with their callers.

## Known follow-ups (from execution, 2026-12-05)

- **Prompt v2 for `arguments`.** Real runs produced statements such as "according to Cointelegraph" and "Decrypt reports". v1 is frozen now that calls exist. v2 should restore the rule against attributing to the publication, and show stance and target in the worked example. Running v2 retracts v1's claims per episode.
- **Proxy move labels.** The feed shows `coin:bitcoin` when the move's entity is not among the claim's own entities. Return the entity name from the moves subquery in `web/lib/claims.ts`.
- **Always-failing articles** are retried and logged on every pass. Add a failure cap when streams land.
- **Old pages.** `signal_moves` no longer gets new rows, so the old signal pages show no moves for new signals until plan item 8 removes them.
- **`isGrounded`** lives in `src/extract.ts`, which plan item 8 deletes. Move it and `normalize` to their own module first.
- **Smaller items.**
  - `episode_items(episode_id)` has no index.
  - A sentence ending exactly at character 600 is cut mid-sentence.
  - Two evidence items on one span keep only the first quote.
  - The feed ignores `next_cursor`.
  - Episode URLs get no http(s) scheme check.
  - Text casts in `shape()` defeat indexes.
  - Test gaps: CRLF, `--limit`, mixed-kind span ordering, voices dedup, merge cycles.
