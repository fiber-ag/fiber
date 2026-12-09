# Story layer: a morning briefing of what moves markets

Written 2026-12-09. Status: draft, awaiting approval.

## Intent

A trader opens Fiber in the morning and sees the handful of stories that matter for markets and the economy right now. Each story is already merged across every source Fiber reads, so the trader does not search or read five articles. Examples of stories, from the founder: "quantum threat to crypto security", "Tesla fails to merge with SpaceX", "Jensen Huang's Senate hearing".

Scope is global: crypto, plus broad tech and macro news that moves markets.

The moat is Fiber's data. Every line in a story traces to a verbatim-checked quote from a named source, and every story shows what the markets it is about did afterwards, computed from CoinGecko data. A summary site can't offer either.

## Why now: the problem, measured

Measured on the local `fiber` database on 2026-12-09.

- The feed unit is the single claim, and most claims are noise. Of 1725 claims, 1271 are `certain` restatements. Typical ones are price prints ("Bitcoin fell below $48,000") and wallet transfers. CoinGecko already shows those prices.
- One source makes most of the noise. `coingecko-news` makes 803 of 1335 live claims. All 1836 of its items have a body under 300 characters, so the extractor is rephrasing headlines.
- The founder's hot topics are split or missing.
  - Quantum has 191 live claims but spans about 10 separate `events` (the NSA directive, the BTC/ETH selloff, EIP-8288, and others). `events` is one level too fine. Entities are far too coarse, since bitcoin alone has 562 claims.
  - Tesla/SpaceX has 13 claims and Jensen Huang has 6, yet 84 item titles mention them. Triage dropped 52 of those 84 items, and 81 of the 84 have no full article text.
- Why triage drops them. `src/triage.ts` marks an item `in` only when a registry alias matches. The registry has `o:tesla` and `o:spacex`, but it has no Nvidia org and no Jensen Huang person. Coverage is bounded by a crypto-centred registry.

## Goals

1. The homepage is a ranked list of 5 to 15 live stories, not a claim feed.
2. A story has a stable identity across days. Tomorrow it shows "day 9, 3 new developments" and keeps the same URL.
3. A story page shows, in order:
   - what happened, as a dated timeline
   - who says what, split by stance
   - the market after (CoinGecko moves for the story's tradable entities)
   - sources
4. Every sentence in a story brief cites claim ids that belong to that story.
5. Broad tech and macro stories reach the pipeline, not only crypto.

## Non-goals

- Personalisation, watchlists, alerts.
- New sources such as YouTube podcasts. They can feed stories later as one more source of named opinions.
- Speaker track records and prediction scoring.
- Replacing `events`. Events stay as the calendar, and a story can contain many events.

## Anti-goals

The build has failed, even if it works technically, when any of these happens.

- A story brief states a fact or number that no cited claim supports.
- A brief reads like generic filler ("Bitcoin fell amid macro fears").
- Bitcoin swallows everything into one story. That is the measured failure of keying stories on entities.
- A story's identity or URL changes from one run to the next.
- The brief says a claim "caused" a move. The only allowed wording is "move after", next to a benchmark, per the README accuracy rules.

## Constraints

- These rules stand: `isGrounded`, code computes every number, and moves read "move after" next to a benchmark (see `README.md`, Accuracy rules).
- Every LLM step goes through `runAgent` and `llm_calls`, keyed by `step`, `prompt_version`, `subject_kind` and `subject_id`, so it is idempotent and auditable. This matches how the `events` agent works in `src/pipeline/resolve.ts`.
- Pages never call an LLM or CoinGecko while rendering.

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| 1. LLM story desk. Each new claim is offered the open stories, and the agent attaches it or opens a new story. A daily pass merges and retires stories. A brief writer summarises from cited claims. | Stable, readable stories built on the existing agent and graph pattern. Costs one LLM call per eligible claim, and needs a merge pass because assignment can drift. | **Chosen** by the founder on 2026-12-09. |
| 2. Embedding clusters (pgvector) that an LLM only labels | Cheaper per claim. But clusters reshuffle between runs, so a story's identity is unstable, and similar wording ("Bitcoin fell") merges stories that are really separate. | Rejected because it breaks goal 2. |
| 3. Swap articles for YouTube podcasts first | More speaker-attributed opinion (64% voiced vs 15% for articles). But the one measured stream had 113 of 178 claims retracted, and the swap fixes neither triage nor the missing story layer. | Rejected for now. It can be added later as a source. |

## Design

### Data shape

```sql
create table stories (
  id            bigserial primary key,
  title         text not null,           -- neutral, like "Quantum threat to crypto security"
  status        text not null default 'open' check (status in ('open', 'closed', 'merged')),
  merged_into   bigint references stories(id),
  opened_at     timestamptz not null,    -- first_said_at of its first claim
  last_claim_at timestamptz not null,
  call_id       bigint references llm_calls(id),
  created_at    timestamptz not null default now(),
  check ((status = 'merged') = (merged_into is not null))
);

create table story_briefs (
  story_id    bigint not null references stories(id) on delete cascade,
  version     int not null,
  body        jsonb not null,            -- see Brief below
  claim_count int not null,              -- claims in the story when written
  call_id     bigint references llm_calls(id),
  created_at  timestamptz not null default now(),
  primary key (story_id, version)
);
```

Membership is an edge: `edges (src_kind 'claim', rel 'in_story', dst_kind 'story')`. This keeps one graph. A claim belongs to at most one open story. When claims or stories merge, see Graph rules for merges.

### Pipeline stages

These run after `resolve` in the pipeline loop, in this order.

1. **Eligibility (code).** A claim is offered to the story desk only when all of these hold.
   - It is `live`.
   - It is not a backward-looking print, meaning a `certain` claim whose target is `price`, `market-cap` or `volume`, with no prediction and no condition.
   - It is not an anonymous wallet transfer.

   These are the skeptic rules measured on 2026-12-09, which kept 675 of 1725 claims. They hide claims and delete nothing. Also excluded are claims whose source item is still under 300 characters (see Upstream fixes).

   Reference query for reproducing the 675. The transfer rule is a regex until a structured field exists.

   ```sql
   -- print: certain, target in (price, market-cap, volume), no prediction, no condition
   not (coalesce(c.target,'') in ('price','market-cap','volume') and c.certainty='certain' and c.prediction is null and c.condition is null)
   -- unvoiced neutral flows
   and not (coalesce(c.target,'')='flows' and c.certainty='certain' and coalesce(c.stance,'neutral')='neutral' and not voiced)
   -- anonymous transfers
   and not (c.certainty='certain' and c.prediction is null
            and c.statement ~* '(0x[0-9a-f]{4}|unknown (new )?(wallet|address)|anonymous wallet|whale wallet|\ma (whale|hacker|trader)\M|labeled address)')
   ```

   The 675 also required an `about` edge to a tradable asset, listed-stock org, or market topic. This design drops that rule, because broad macro stories must stay eligible.

2. **Story desk (LLM, step `story`, subject = claim).**
   - Input: the claim (statement, quote, speaker, entities, events, `first_said_at`) and up to 20 candidate open stories. Candidates are ranked in code by shared entities and shared events with the claim, plus trigram similarity to the title. Each candidate carries its title and its 3 most recent claim statements.
   - Output: `{ story_id }`, `{ new_title }`, or `{ none: true }`. "None" covers a one-off with no story yet.
   - A claim answered `none` is offered again when a later claim opens a story on the same entities. This is how two related one-offs become a story.

3. **Merge and retire (LLM, daily, step `story-merge`).**
   - Code builds candidate pairs of open stories with high entity overlap. The agent answers same story or not. A merge moves `in_story` edges to the older story and marks the other `merged`.
   - Code closes a story after 72h with no new claim. A new claim can reopen it through the desk.

4. **Brief writer (LLM, step `story-brief`, subject = story).**
   - Runs when a story has gained at least 3 claims since its last brief, or has none yet and holds 3 or more claims.
   - Input: every claim in the story (id, statement, quote, speaker, stance, stance entity, source, `first_said_at`).
   - Output: the brief, below.

### Brief

```json
{
  "headline": "one sentence on where the story stands now",
  "timeline": [{ "date": "2026-12-02", "text": "...", "claims": [123, 456] }],
  "views":    [{ "stance": "bearish", "text": "...", "claims": [789] }],
  "open_questions": [{ "text": "...", "claims": [321] }]
}
```

A check in code (`story-brief` parse) rejects a brief when any of these is true.

- A cited id is not in the story.
- An item cites no claims.
- A number in the text is missing from the statements of its cited claims. This extends the `isGrounded` rule to numbers.

A rejected brief is not stored, and the previous version stays.

### Heat and ranking (code only)

`heat = distinct sources with a claim in the last 24h × log(1 + claims in the last 24h)`. Show the delta against the prior 24h as ▲ or ▼. The homepage ranks open stories by heat. A story with fewer than 3 claims or only 1 source never reaches the homepage.

The market-after block needs a new precomputed job, `story_moves`, because pages never call CoinGecko. It does not reuse `claim_moves`.
- Targets are the tradable entities on the story's claims.
- The move runs from the story's `opened_at` to now and is refreshed each moves pass. It sits next to the same benchmark rules as `src/move-math.ts`.
- **US stocks use CoinGecko's tokenized-stock listings** (for example `cg:tesla-xstock`, `cg:nvidia-ondo-tokenized-stock`, both already in the registry). The label reads "TSLA via tokenized stock". This keeps CoinGecko as the single price source.
- A story with no tradable target shows no market block. The page never shows an empty or estimated one.
- The AI writes no number.

### Upstream fixes

1. **Triage stops being registry-bound.** Today an item with no alias hit is `out`, and `buildArticleEpisodes` (`src/pipeline/episodes.ts:46`) only reads `triage = 'in'`. The live pipeline never calls the gate; only the old `extract.ts` path does.
   - Change: in poll, an item with no alias hit goes to the gate (`src/gate.ts`, haiku). A yes flips it to `triage = 'in'`. The episodes path stays as is.
   - Widen the gate prompt from "about a candidate entity" to "market- or economy-relevant". It must accept an empty candidate list.
2. **Entity discovery (new).** Measured on 2026-12-09, no step creates entities from articles. Only the registry seed, a human alias (`src/identity.ts`) and stream speaker naming insert into `entities`. So a gated item about Nvidia gets claims with no `about` edges.
   - Change: the arguments agent may propose new `person` and `org` entities, with name and type, when a claim is about someone with no candidate.
   - Code creates them with `meta.origin = 'agent'`, after checking for an existing alias match on the name. Tradability goes through the existing `verifyOrgTradableViaCoinGecko`.
   - Builder's call: the id scheme, and how to dedupe near-identical names.
3. **No extraction from headlines.** Applies to sources that link to an article (RSS, `coingecko-news`). Telegram posts and streams are exempt.
   - An item whose `coalesce(article_text, body)` is under 300 characters first gets full text through the existing fetcher (`src/images.ts` already writes `article_text`).
   - If the fetch fails, the item is skipped, not extracted.
   - Measured, this applies to all 1836 `coingecko-news` items.
4. **Backfill.** For items since 2026-12-01, fetch full text for headline-only `coingecko-news` items and re-extract them. The new claims replace the old ones through the existing retract-on-new-version path in `run.ts`. Then run the story desk over all eligible live claims since 2026-12-01. Claims from items still under 300 characters are not eligible.

### Graph rules for merges

- **Claims merge** (`resolve.ts` `COPIED`). The surviving claim keeps its own `in_story` edge, if it has one. Otherwise it takes the loser's edge. It never ends up with two.
- **Stories merge.** Each `in_story` edge on the merged story is retracted (`retracted_at`), and a new edge points at the surviving story. History stays in the graph, and the surviving story's id never changes.

### Web

- `web/app/page.tsx` becomes the story list. Each row shows title, heat ▲/▼, age ("day 9"), claim and source counts, the headline, and the top 2 market moves.
- New page `web/app/stories/[id]` shows the brief, the full claim list grouped by date, the market-after block, and sources.
- The current claim feed moves off the homepage. It stays reachable at `web/app/claims`.

## Verification

These are checked on the real database and the running web app, over 2026-12-01 to 2026-12-09.

- Quantum claims land in at most 2 open stories, and not in a bitcoin catch-all.
- After the triage fix and a re-poll, the Jensen Huang hearing and Tesla/SpaceX each form a story with at least 3 claims from at least 2 sources.
- Every brief passes the citation and number check. One deliberately bad brief, with a number not in its cited claims, is rejected. This gets a test in `test/`.
- Re-running the desk on the same claims changes no story id, because the stage is idempotent.
- The founder reviews the top 10 homepage stories on the running app.

## Left to the builder

- Prompt wording for `story`, `story-merge` and `story-brief`.
- The exact candidate ranking for the desk, and the overlap threshold for merge candidates.
- The migration number and file name.
- UI layout within the row and page contents listed above.
- Whether the brief writer uses sonnet or a cheaper model. Measure it on the quantum story first.
