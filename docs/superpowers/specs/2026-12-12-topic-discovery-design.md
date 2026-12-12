# Topic discovery: topics come from what followed people talk about

Date: 2026-12-12. Status: approved 2026-12-12. Builds on `2026-12-11-follow-people-design.md`.

## Intent

Fiber follows people, and its moat is the record of what they say. A post only becomes a claim if it mentions
something Fiber already tracks: a registered person, organisation, coin or topic. Topics are a fixed, hand-written list
(rates, inflation, oil, and the three added on 2026-12-12: post-quantum, chip export controls, AI policy). Whatever people
start talking about next is invisible until someone writes it into the registry.

The first real read (2026-12-12, local) shows the size of the gap: of 1,477 stored posts from followed people, 1,113
(75%) mentioned nothing tracked and were dropped before any claim was filed.

This design makes topics general. Once a day Fiber reads everything followed people posted in the last week, finds the
subjects several of them are talking about, and adds those as topics, with match phrases and linked markets. The dropped
posts that match are picked up again and flow into claims, moves, stories and the trending homepage like any other.

## Decisions made in the conversation

| Decision | Choice |
|---|---|
| Fixed or general topics | General. Topics are discovered from what followed people talk about. The hand-written topics stay as seeds. |
| Who approves a new topic | Nobody. A topic goes live by itself once enough distinct followed people post about it within **7 days**. The bar scales with the follow list: `max(2, round(followed / 60))`, so 2 people at 138 followed, 3 at about 180, 5 at 300. `FIBER_TOPIC_MIN_AUTHORS` overrides it. |
| What discovery reads | **Every** post by followed people in the last 7 days, matched or not. A subject that always comes up next to a tracked coin ("yen carry trade" beside BTC) must still be found. About 30% more input than reading only unmatched posts. |
| Undo | Every discovered topic is logged with its evidence posts and can be retracted with one command. A retracted topic is blocked: discovery never creates it, or a topic with any of its phrases, again. |
| Broad phrases | The flood guard is loose: a phrase is refused only if it matches more than **15%** of stored posts in the window, so big subjects (tariffs, a shutdown) can still become topics. |
| Order of reading | The X reader reads each person's newest 7 days first, then backfills older weeks, so discovery sees fresh talk from day one. |
| Markets | The AI links 1 to 3 markets, chosen **only** from targets Fiber can already price: CoinGecko coins and categories and the macro markets. A topic with no fitting market still groups claims but measures no move. |

## Goals

- A subject enough followed people (the scaled bar) post about within 7 days becomes a topic within a day of crossing that bar.
- Posts dropped earlier that match a new topic are re-read: within the 90-day backfill horizon, they become claims.
- A discovered topic's claims get moves measured on its linked markets, through the same path fixed topics use.
- Every discovered topic is traceable to the posts that justified it, and removable.

## Non-goals

- No new UI. Discovered topics reach the trending homepage through claims and stories, which already exist.
- No topic decay or expiry. A topic that goes quiet stays; it simply gets no new claims.
- No discovery from articles, Telegram or streams. Followed people's X posts only; the audio stage can feed it later.
- No new market data sources. A subject with no priceable market is tracked without moves.

## Anti-goals

- Never create a topic from one loud account. The bar counts distinct authors, not posts.
- Never trust the AI's word that a subject crosses the bar. Code re-checks it against the posts.
- Never add a match phrase so loose it floods triage ("AI", "chips", "the market"). A phrase that would match a large
  share of all stored posts, or that is already another entity's alias, is refused.
- Never invent a market target. A target outside the priceable list is dropped.

## Constraints

- LLM calls go through the existing agent and `llm_calls` path, like every other step, and are visible in `fiber cost`.
- Discovered topics live in the database, not in `registry/entities.json`. `fiber seed` upserts registry entities and
  must leave discovered topics and their aliases untouched (it does today: it only replaces aliases of registry entities).
- Moves today read a topic's markets from the fixed `macroProxies` map in `src/move-math.ts` keyed by `meta.market`.
  Discovered topics carry their targets on the entity, so the move path must read them from there.
- Budget: one discovery call a day, about 1,500 short posts in (roughly 90k input tokens). It must fit one call or be
  split into a few; it must not scale with the number of posts by making one call per post.

## Approaches considered

- **A. Cluster with embeddings, name with the AI.** Accurate grouping, but Fiber has no embedding store and it adds a
  dependency. Rejected for now.
- **B. One daily AI pass over dropped posts, verified by code (chosen).** The AI proposes subjects with match phrases
  and evidence; code keeps only those whose phrases really match posts by 3 or more distinct followed authors in 7 days.
  Uses what exists: the agent runner, the matcher, the registry tables.
- **C. Count frequent phrases in code alone.** Cheap, but cannot tell "rate cut" from "great cut", names subjects badly,
  and cannot pick markets. Rejected.

## Design

### Data shape

A discovered topic is an `entities` row: `id t:<slug>`, `type topic`, `name`, and `meta`:
`{ market: <slug>, targets: [coin:… | cat:… | macro market], discovered: { at, call_id, authors: [entity ids], posts: [item ids] }, status: 'live' | 'retracted' }`.
Its match phrases are `entity_aliases` rows with mode `word_ci`, as hand-written topics have.

### The daily pass

1. **Input.** Every X item from the last 7 days whose author is followed, `triage` in or out, each cut to its first 280
   characters, with its author id. Also the names of every existing topic, so the AI does not propose duplicates, and
   the priceable target list: the macro markets, the CoinGecko categories in `CATEGORY_IDS`, and the coins Fiber prices.
2. **Ask.** The AI returns subjects: name, 2 to 6 match phrases that appear word for word in the posts, the post ids
   that discuss it, and 0 to 3 targets from the list.
3. **Verify in code.** For each subject:
   - run its phrases through the real matcher over the input posts; keep the subject only if the matched posts come
     from at least the scaled bar of distinct followed authors;
   - drop any phrase that is already an alias of another entity, or that matches more than 15% of all stored
     posts in the window (the flood guard);
   - drop targets not in the priceable list;
   - drop a subject whose surviving phrases are fewer than 2, that duplicates an existing topic, or whose name or any
     phrase belongs to a retracted topic.
4. **Create.** Insert the entity and its aliases in one transaction; log the call id and the evidence.
5. **Re-read.** Re-match X items with `triage = 'out'` from the last 90 days against the new aliases; set `triage = 'in'`
   and write `item_mentions` for each match. The existing episode builder then picks them up. Posts already argued
   are not argued again; the topic gathers claims from new posts and re-read posts onward.

The pass runs at most once every 24 hours, from the pipeline loop (throttled like other periodic steps), and on demand
with `fiber topics discover`.

### Moves

`moveTargets` gains the discovered topics' `meta.targets`, read from the entity, so a claim about a discovered topic
gets moves on its targets exactly as a claim about `t:rates` does today. Fixed topics keep `macroProxies`.

### Undo and inspection

- `fiber topics list` shows discovered topics with date, authors count, phrases and targets.
- `fiber topics retract t:<slug> --reason TEXT` sets `status: 'retracted'`, deletes its aliases, and retracts its
  `about` edges, using the existing edit and revision path so it can be undone. Claims that only existed because of the
  topic stay, but no longer count toward it.

### Success

- After a week of running: at least 5 discovered topics, each traceable to at least the bar of followed authors.
- The share of followed people's posts dropped at triage falls well below 75%.
- No discovered phrase triages in more than the flood-guard share of posts.
- Discovery spend stays at one or a few calls a day.

## Left to the builder

- How the coin part of the priceable list is bounded (start with coins that already have prices in Fiber).
- Whether discovery shares the article lesson pool (start without lessons).
