# Fiber agent pipeline, knowledge graph and memory

Status: approved design, pending sign-off. Written 2026-12-05. Replaces the beat-based desk plan in `docs/pivot.md`.

## Intent

Fiber turns what people say about markets into a clean, linked record of claims. It reads live broadcasts, articles, and later posts on X. It keeps only real conversation and reporting, works out who said what, and links each claim to its evidence, the entities and events it is about, and the claims it supports or attacks. A claim heard on TV, reported in an article, and reposted on X is one claim with three pieces of evidence, not three feed items.

**Who reads it.** People who need current market updates across the whole economy (macro, equities, crypto, policy), and agents that read the same data through an API.

**Why.** The data and the pipeline that cleans it are the moat. Anyone can scrape feeds. The product is that every record is deduplicated, attributed, linked, and traceable to its source.

**Near-term target.** The CoinGecko Long Tail hackathon (Analytics, Data & Media). Submission is around 2026-12-15 (unverified, see `docs/hackathon-plan.md`). The rules need CoinGecko data at the core and some Solana use. The product is economy-wide. CoinGecko is one of its data sources and the price measure for claims about crypto assets.

## Goals

- Agents specialized by job, not by beat. Each pipeline stage is one agent (or plain code where code is enough), with its own inputs, outputs, and eval score.
- One knowledge graph holding the data model below, with stable IDs that survive merges.
- Memory so that the same speaker and the same entity are recognized across streams and sources, and so agents improve from corrections.
- Every record traceable: which source, which span, which agent call, which edits.
- A live-stream claim appears in the feed within a few minutes of being said.

## Non-goals

- Beat desks (crypto, macro, tech). The beat is a property of entities, not of agents.
- A separate graph database or vector database.
- Agents that rewrite their own prompts.
- Research and content agents (later, see Phases).
- X ingestion before the hackathon (later, see Phases).

## Anti-goals

These would make it a failure even if it runs:

- A noisy feed: promos, teasers, re-reports, and the same story from five outlets shown as five items.
- A wrong record that cannot be traced to its source or fixed everywhere it spread.
- A silent edit. Every change to stored data is a revision that can be read and undone.
- A model-written number. Prices, moves, counts, and times come from code.
- "Self-improving" agents whose quality drops without anyone seeing it.

## Constraints

- Node 26 (native TypeScript), Postgres 16 with `pg_trgm` only. Judges must run it from the README, so no pgvector, no graph database, no new hosted service.
- Models through `src/llm.ts` (`claude` CLI, or the Anthropic API when `ANTHROPIC_API_KEY` is set). No embedding API.
- The speech service (`speech/`, faster-whisper and pyannote on a GPU host) stays local. It is not hosted for judges.

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **A. Staged pipeline in Postgres, one agent per job** | More tables and stage handoffs. Each job is separately replayable and evaluable, and it reuses the existing polling, speech, grounding, speaker naming, and `src/agent.ts`. | **Chosen by the team.** The moat is measured quality, and A gives each job its own score. |
| B. One large extraction call per item, cleanup after | Fastest and cheapest. No jobs to specialize or evaluate separately, so quality plateaus. | Rejected. Works against the job-specialized design. |
| C. Free-running multi-agent system on a queue or agent framework | Most flexible. New infrastructure, and runs are hard to replay and evaluate. | Rejected for now. |

## Sources

Each source kind has its own front stage. All of them produce the same thing: **episodes** and **evidence spans**. Everything after that is shared.

| Source | Arrives as | Front stage |
|---|---|---|
| Live streams and broadcasts | Diarized transcript windows from the speech service, plus voiceprints | Noise removal, then speaker identification |
| Articles, RSS, CoinGecko `/news` | Title and body (`items` today) | Noise gate, then attribution inside argument extraction |
| X via Grok (phase 2) | Posts, reposts, quote posts | Author is the speaker. A repost is a re-report span, not a new claim |

CoinGecko is also a data source for facts that need no extraction (public treasury changes, existing `src/coingecko.ts`) and the price source for outcomes.

## The pipeline

Each stage is idempotent: it picks up rows that have no successful call for its agent and prompt version, the pattern `src/agent.ts` and `pendingFor` already use. A failed call leaves one `llm_calls` row with its error and is retried up to 3 times.

| # | Stage | Agent id | Model or code | Reads | Writes |
|---|---|---|---|---|---|
| 0 | Source adapters | none | code | feeds, speech service, CoinGecko | `episodes`, raw text |
| 1 | Spans | none | code | stream segments by turn; article passages | `spans` |
| 2 | Noise removal | `noise` | Haiku | stream spans; article gate | span `noise` label: `conversation`, `promo`, `prompting`, `replay`, `other` |
| 3 | Speaker identification | `speaker` | code first, Sonnet fallback | voices, voiceprints, transcript, identity memory | span `person_id` with confidence |
| 4a | Entity recognition | `entities` | gazetteer in code, Haiku for unknown names | spans, aliases | entity mentions; new-entity proposals |
| 4b | Argument extraction | `arguments` | Sonnet | clean spans of one episode window, speakers | claims, premises, support and attack links, all as drafts |
| 5 | Merge and check | none | code | 4a and 4b outputs | graph rows. A draft whose quote is not in its span, or whose entity is unknown, is dropped and logged |
| 6 | Resolution | `resolve` | code candidates, Sonnet to confirm | new claims and spans | `same_as`, `re_report_of`, `refers_to` event edges; `first_said_at` |
| 7 | Publish | none | code | resolved claims | the feed and the API |
| side | Outcomes | none | code | claims about crypto assets, and claims about mapped macro topics | price moves after the claim from CoinGecko and Solana pools (existing `src/moves.ts`) |
| side | Review | `review` | Sonnet | samples of each stage's output, labels | per-stage scores, incidents, lessons |
| side | Cleaning | `clean` | Sonnet with typed edit tools | the graph, review findings | revisions only |

4a and 4b run side by side on the same window. Argument extraction names entities as text mentions. Stage 5 resolves those mentions to entity ids using 4a's output, so neither waits on the other.

**What counts as the same claim (decided).** Two spans are evidence for one claim when they assert the same thing about the same entity, whoever says it. A re-report of Musk's words and a second analyst independently making the same forecast both join the existing claim. The difference is kept: a re-report adds an `evidenced_by` edge and a `re_report_of` edge between spans, while an independent speaker also adds a `voices` edge. The feed shows how many people voice a claim, and each speaker's record counts it. Two claims are not the same when their direction, threshold, target time, or condition differ.

Stage 6 finds candidates without embeddings. A candidate is a claim within 7 days that shares an entity and has `pg_trgm` similarity over a threshold on its statement, or a span with high trigram similarity to an earlier span (a replayed clip). The `resolve` agent confirms or rejects each candidate. `first_said_at` is the earliest `said_at` among a claim's spans, which gives every claim a place on one global clock.

## Storage of raw input (builder's call)

`items` stays as the raw layer that polling writes. An episode points to its items: one item for an article or a post, and every window item of one stream session. `llm_calls` gets `subject_kind` and `subject_id` columns so stages that work on spans, windows, or candidate pairs are idempotent the same way item-level stages are today. Existing articles and stream windows are backfilled through the new pipeline. The old `signals` are not converted. Judges run from a database snapshot seeded with processed streams, since the speech service is not hosted (as `docs/hackathon-plan.md` already decided).

## Outcomes (decided)

Every claim whose entity is a crypto asset, or a topic in the macro proxy table, gets the price move after its `first_said_at`, each next to a benchmark. The macro proxy table from `docs/hackathon-plan.md` stays: a fixed table in code maps macro topics (rates, inflation, equities, liquidity, usd, and so on) to crypto proxies such as BTC, SOL, and the Solana ecosystem category. The AI never invents a link between a topic and a market. Moves are shown as "move after", never as caused. Live claims get the next 15 minutes, hour and day; article claims get the next hour, day and week, as today.

## The knowledge graph

Typed node tables plus one edge table with a closed set of relations, all in Postgres.

**Nodes**

| Table | Holds | Key fields |
|---|---|---|
| `entities` (exists) | assets, people, orgs, topics | `type in (asset, person, org, topic)` |
| `episodes` | one source unit: a stream session, an article, a post | `source_id`, `kind in (stream, article, post)`, `url`, `published_at` |
| `spans` | evidence: a stream turn or an article passage | `episode_id`, `text`, `t0`/`t1` seconds or char offsets, `said_at`, `person_id`, `voice_label`, `noise`, `attribution in (primary, reported)` |
| `claims` | an assertion | statement, stance, certainty, condition, target, prediction, `target_time`, `first_said_at`, `status in (live, merged, retracted)` |
| `events` | something that happened or is scheduled | name, `occurs_at`, kind |

Fields carried over from `src/claim.ts` and migration 017: stance, certainty, condition, target, prediction (price or event, with threshold and `resolves_if`), target time. Migration 017 and `src/claim.ts` are rewritten to fit this model, since they are not yet committed.

**Edges** (`edges` table: `src`, `rel`, `dst`, `confidence`, `call_id`, `created_at`, `retracted_at`)

| rel | from → to |
|---|---|
| `voices` | person or org → claim |
| `supports`, `attacks` | claim → claim (a premise or counterclaim to a claim) |
| `about` | claim → entity |
| `refers_to` | claim → event |
| `evidenced_by` | claim → span |
| `same_as` | claim → claim (merge; the source claim's status becomes `merged`) |
| `re_report_of` | span → span |
| `alias_of` | entity → entity |

An edge is never deleted. A wrong one gets `retracted_at`. A merged claim keeps its id and points to the claim it joined, so an agent holding the old id can follow it.

## Memory

### Identity memory (consistency)

- **Voiceprints.** The speech service already computes a pyannote embedding per voice, but keeps it in memory for one session. It will return each voice's embedding with its segments. Fiber stores them in `voiceprints` (`person_id`, `embedding real[]`, `session`, `n`). A new voice is compared by cosine similarity in code against stored voiceprints. A confident match names the voice with no model call. A weak match goes to the `speaker` agent with the top candidates attached.
- **Aliases.** `alias_of` edges map names to entities ("CZ" to Changpeng Zhao, "the Fed" to the Federal Reserve). They come from the cleaning agent and from human corrections. Triage and stage 4a read them.
- Name strings stay in `entity_aliases`, which triage already reads. `alias_of` edges only join two entity rows that turned out to be the same entity.
- Every identity link stores its confidence and evidence, so a wrong one can be found and retracted. *Builder's call:* retracting a speaker link reassigns the spans and moves the `voices` edges, and marks the claims from those spans for re-extraction. It does not re-run them or undo merges automatically during the hackathon phase.

### Working memory (agents improve)

- **Lessons.** When the review agent or a human corrects an output, the correction is stored in `memories` as a lesson: `agent_id`, `scope_kind in (global, source, entity, episode)`, `scope_id`, `body`, the example it came from, `status in (active, retired, promoted)`.
- **Context assembly.** Before a task, an agent's context is built from the graph neighborhood of its input (known speakers of the source, aliases of the entities, recent claims about them) and the active lessons matching its scope.
- **Promotion.** A lesson never changes a prompt by itself. A person, or later the review agent, folds lessons into a new prompt version or a code rule. That version ships only when the stage's eval score on the labeled set holds or rises.
- **Agent state.** `agent_state` (`agent_id`, `scope`, `cursor jsonb`, `notes`) holds where an agent is in a stream and its open questions, so it resumes after a crash or switches streams without losing its place.

## Who speaks in an article (builder's call)

A quoted person or a company's own release is the speaker. A statement that the outlet makes on its own authority (a price move, a hack, a ruling) has no `voices` edge and has attribution `reported`. Analysis written by the outlet is not a claim unless it names who holds the view. This matches the rule extraction prompt v6 already follows.

## Revisions and the cleaning agent

The cleaning agent cannot write SQL. It calls typed edits: merge claims, retract an edge, add an alias, rename an entity, reassign a span's speaker, mark a span as noise. Each edit writes a `revisions` row (`target table and id`, `before`, `after`, `actor`, `call_id`, `reason`, `undone_at`) in the same transaction as the change. Human corrections use the same edits. Undo applies `before`.

## Quality and evaluation

- Precision over volume: a wrong or duplicated claim costs more than a missed one.
- Each stage has a labeled set and a score. The existing `src/eval.ts` and `eval/set.json` are the starting point.
- *Builder's call:* for the hackathon, each scored stage gets about 50 examples labeled by the team, seeded by model output and corrected by hand. Model-only references are not used as ground truth.
- The review agent samples each stage's recent output, scores it, and files incidents and lessons. It reports. It does not edit.

## Consumers

- **Feed.** Resolved claims, newest first by `first_said_at`, each with its speakers and how many people voice it, entities, evidence spans (linked to the moment in the video or the article), stance, and the price moves after it when the claim has outcomes.
- **API for agents.** JSON over HTTP from the Next.js app: claims, entities, speakers, spans, edges, and revisions, with stable ids and a schema version.

## Phases

**Hackathon (by about 2026-12-15).** Built in this order (decided), each step working end to end before the next:

1. Articles, RSS and CoinGecko news through spans, entities, argument extraction, merge, outcomes, the feed page and the read-only API.
2. Streams: noise removal and speaker identification.
3. Resolution across sources, with the same-claim rule above.
4. Identity memory: voiceprints and aliases.
5. Review agent scoring stages 2, 3 and 4b.
6. Cleaning agent with merge, alias, and speaker edits, and revisions.
7. Working memory: lessons stored and put into context. Promotion is done by hand.

**After.**

- X via Grok. Image-based speaker detection from frames (conf-tracker's frames code is the starting point). Research and content agents. Review-driven prompt promotion. Event-claim resolution with web search.

## Existing code

| Code | Fate |
|---|---|
| `src/agent.ts` | Kept as the agent core |
| `src/desks.ts`, `prompts/desk/` | Removed. Beat desks are a non-goal |
| `src/claim.ts`, migration `017_claims.sql`, their tests | Rewritten for this model. Migration 017 was applied to the dev and test databases, so they need it dropped and reapplied |
| `src/poll.ts`, `src/rss.ts`, `src/triage.ts`, speech client, `src/speakers.ts`, `isGrounded`, `src/moves.ts` | Reused by stages 0, 3, 4a, 5 and outcomes |
| `src/extract.ts`, `src/classify.ts`, `signals*` tables, news pages in `web/` | Replaced. Removed after the new feed works, together with their callers |

## Left to the builder

- Table and column names beyond those above, indexes, and migration numbering.
- Prompt wording for each agent, inside the rules above.
- Thresholds (voiceprint match, trigram similarity), set from eval data.
- Polling intervals, as long as a stream claim reaches the feed within a few minutes.
- The API's routes and pagination.
