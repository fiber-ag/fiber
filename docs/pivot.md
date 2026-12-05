# Pivot: desks of journalist agents producing claims

Written 2026-12-05. Replaces the news-app direction in `hackathon-plan.md`.

## What changes

Fiber stops being a news front page. The product is the **claim**: who said what about which entity, quoted from where, and whether it came true. Specialized agents ("desks") work like a newsroom. Each one covers a beat, reads its sources, and files claims in one shared shape (`src/claim.ts`, table `claims`).

What stays: polling, triage, the grounding check (`isGrounded`), speech-to-text for broadcasts, CoinGecko price math, the `llm_calls` audit log.

What goes once desks file claims: `signals`, `signal_entities`, `signal_markets`, the classifier pass, and the news pages in `web/`. A claim carries its entity, target and stance itself, so the separate classify pass has no job left.

## The claim

The sketch's fields, with the additions it asked for.

| Field | Column | Notes |
|---|---|---|
| Speaker | `speaker_entity_id`, `speaker_name`, `speaker_role` | Role at the time ("CEO, SpaceX"). Name kept even when the speaker is not in the registry. |
| Entity | `entity_id` | Asset, person, org, or **topic** ("AI trade", "inflation"). Topic is a new entity type. |
| Target | `target` | Closed vocabulary per desk ("earnings", "revenue", "price"). |
| Claim | `claim` | Normalized one-line restatement. |
| Quote | `quote`, `quote_at_s` | Verbatim, must appear in the source. `quote_at_s` is the offset into a video, so the link jumps to the moment. |
| Source, link, metadata | from `items` and `sources` | Not duplicated on the claim. |
| Timestamp | `said_at` | When it was said. Differs from publish time for clips and reposts. |
| Target time | `target_time` | Null when the claim names no date. |
| Type | `prediction.type` | `price` or `event`, null for a claim about the present. |
| Metadata | `metadata` | Anything a desk wants that has no column yet. |

Added fields and why each earns its place:

- **`attribution`** (`primary` or `reported`). "Musk said X" from Musk differs from a reporter relaying it. Already proven in extract prompt v6.
- **`stance`** (`bullish`, `bearish`, `neutral`). Lets a reader scan a speaker's record by direction.
- **`certainty`** (`certain`, `likely`, `possible`). "Will double" and "could double" are different claims. Scoring a hedge as a miss is unfair to the speaker.
- **`condition`**. "If the Fed cuts, BTC hits 150k" only resolves if the condition happened.
- **`prediction.threshold`** (`direction`, `value`, `unit`). Turns "increase by 2x" into `{up, 2, x}` so code checks it, not the model.
- **`prediction.resolves_if`** for events. A yes/no sentence the resolver tests. Without it, "earnings will double" has no agreed meaning.
- **`desk`** and **`call_id`**. Which agent filed it and the exact prompt and model behind it.
- **`claim_resolutions`** (separate table). Verdict (`true`, `false`, `partial`, `unresolvable`), evidence, time. Desks write claims, the resolver writes verdicts, so they never write the same row.

Not added: a confidence score from the model. It is not calibrated and readers would trust it.

## The pipeline

```
sources ─poll─> items ─triage─> desk router ─> desk agent ─checkDraft─> claims
                                                                          │
                              target_time passes ─> resolver agent ─> claim_resolutions
```

1. **Router.** Code, not a model. Triage already finds the entities in an item. Each desk lists the entity types and ids it owns (`DESKS` in `src/desks.ts`). The router is the desk's pending query (`pendingFor`): an item is pending for every desk that owns one of its entities and has no answered call on it at the current prompt version.
2. **Desk agent.** One model call per item, with the desk's prompt, entity list and target vocabulary. Output is `draftSchema(targets)`.
3. **Fact-check.** `checkDraft` in code. Quote grounded, entity known, target on the desk, price predictions only on assets, target time after said time. A failing draft is dropped and logged, never repaired.
4. **Resolver.** Runs on claims whose `target_time` has passed. Price predictions resolve in code from CoinGecko. Event predictions go to a resolver agent with search, which must cite evidence.

A desk is configuration, not code: `{ id, beat, owns, targets }`. Every desk shares `prompts/desk/vN.md`, which fills in `{{beat}}`. Adding the macro desk is one entry in `DESKS`.

### The agent core

`src/agent.ts` is the one shape every model-calling agent fills in, borrowed from conf-tracker's `AgentDefinition`:

- `id` is the `step` of the agent's `llm_calls` rows (`desk:crypto`), so every call names its agent and prompt version.
- `schema`, `message` and `parse` say what to ask and how to read the answer.
- `store` writes what the answer yields. `runAgent` runs it in the same transaction as the call's row. A failed call, a bad answer or a failed store still leaves exactly one row with its error, so pending queries retry failures and cap them at 3.

The resolver, and later the existing gate, classify and speakers steps, become agents on this same core.

Code decides what the model must not. It checks the quote against the source, checks that the entity is a candidate, picks the speaker of a stream quote from its diarized turn, and works out `said_at` and `quote_at_s` from the turn's offset.

## Starting desks

| Desk | Beat | Targets | Resolves from |
|---|---|---|---|
| crypto | coins, Solana ecosystem, treasuries | price, tvl, volume, listing, launch | CoinGecko (code) |
| macro | Fed, ECB, BoE, rates, inflation | rates, inflation, labor, policy | releases (resolver agent) |
| tech | founders, AI, big tech | revenue, earnings, launch, valuation | filings and news (resolver agent) |

## Build order

Each step ends in a check.

1. Schema. `src/claim.ts`, migration `017_claims.sql`, `test/claim.test.ts`. **Done.**
2. Agent core and the crypto desk end to end. `src/agent.ts`, `src/desks.ts`, `prompts/desk/v1.md`, `pnpm fiber desk`, `test/desk.test.ts`. **Done** against a fake model.
   Next check: run `pnpm fiber desk --once --limit 20` on real items and compare with the v6 signals for the same items.
3. Price resolver in code. Check: backfilled claims with past target times get verdicts.
4. Macro and tech desks. Event resolver agent.
5. Delete signals, classify, and the news pages. Web shows claims and speaker track records.
