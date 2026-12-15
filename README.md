<p align="center">
  <a href="https://fiber.ag"><img src="docs/banner.png" alt="Fiber: market intelligence from what people say, measured against what markets did next" width="100%"></a>
</p>

<p align="center">
  <a href="https://fiber.ag"><b>Live demo</b></a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#how-the-coingecko-api-is-used">CoinGecko API</a> ·
  <a href="#how-solana-is-used">Solana</a> ·
  <a href="#getting-started">Setup</a> ·
  <a href="docs/how-it-works.md">How it works</a>
</p>

<h1 align="center">Fiber</h1>

<p align="center">
  Built for the <b>CoinGecko Long Tail hackathon</b>, Analytics, Data &amp; Media track.<br>
  Market data by <a href="https://www.coingecko.com/">CoinGecko</a>.
</p>

Fiber reads news feeds, central-bank and regulator releases, and live broadcasts, extracts verified claims, and tags each one with the markets and tokens it is about. Then it measures what those markets did next, using CoinGecko data and Solana DEX pools.

![Fiber Voices: direct quotes with speaker, market tag, stance and source, beside opposing views and this week's topics](docs/screenshots/home.png)

## Contents

- [Overview](#overview)
- [Screenshots](#screenshots)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Running Fiber](#running-fiber)
- [How the CoinGecko API is used](#how-the-coingecko-api-is-used)
- [How Solana is used](#how-solana-is-used)
- [Accuracy rules](#accuracy-rules)
- [Performance](#performance)
- [Testing](#testing)
- [Deployment](#deployment)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [What we built during the hackathon](#what-we-built-during-the-hackathon)

## Overview

On a live Fed broadcast, a speaker says something bearish on rates at 18:21. Fiber shows the quote and who said it, tags it `rates ▼`, and fills in what BTC and SOL did over the next 15 minutes, hour and day, each next to a benchmark. Feed claims (articles, releases) get the next hour, day and week. With `moves --watch` running, the Solana ecosystem category's market cap follows from the hour mark.

Fiber provides:

- **Grounded claims.** Every claim quotes its source word for word, with the speaker attached.
- **Market tags.** Each claim is tagged with markets, tokens and a stance, from a fixed label list.
- **Moves after claims.** The price move of each tagged market over fixed windows, next to a benchmark.
- **Claim resolution.** Repeated claims are merged, re-reports are linked, and related claims are grouped into events and stories.
- **SOL treasuries.** Treasury value changes split into SOL added or removed versus SOL's price move.

## Screenshots

| | |
|---|---|
| ![Topics: the story in focus, latest stories, trending stories and what is happening this week](docs/screenshots/topics.png) | ![Opposing views on Ethereum: a bullish and a bearish claim side by side with their sources](docs/screenshots/compare.png) |
| **Topics.** The story in focus, the latest stories, and which topics people talk about most this week. | **Opposing views.** A bullish and a bearish claim on one market, side by side, each linked to its source. |

![Solana market page with SOL/USDC Orca pool candles and CoinGecko stats](docs/screenshots/solana.png)

**Solana market page.** Daily candles from the SOL/USDC Orca pool through CoinGecko's onchain API, with CoinGecko market stats beside them.

## Architecture

Fiber is a set of long-running loops and one web app around one Postgres database. The loops never call each other. Each loop reads what the previous one wrote and records what it has done, so each loop can crash, restart or run twice without harm.

![Fiber system overview](docs/diagrams/system-overview.svg)

| Service | Command | Does |
|---|---|---|
| poll | `pnpm fiber poll` | Fetches feeds, CoinGecko news, treasury transactions and stream windows into `items` |
| pipeline | `pnpm fiber pipeline` | Argues claims out of new episodes, then resolves claim pairs, links events and updates stories |
| moves | `pnpm fiber moves --watch` | Prices the move after each claim and snapshots sector market caps |
| videos | `pnpm fiber videos sync` | Reviews and scores the claims extracted from videos, once an hour. It fetches nothing: a video comes in only as a video run |
| video runs | `pnpm fiber videos add URL [--images]` | Queues one YouTube video for the stream box: transcribed, speakers separated and named, then claims. `videos queue` lists runs, `videos cancel ID` stops one. Also on the Status page |
| web | `pnpm web` | Next.js app on http://localhost:3100. Pages never call CoinGecko while rendering |
| speech | `speech/` | Python speech-to-text service for live broadcasts, run on a GPU host. See [speech/README.md](speech/README.md) |

Every LLM call is logged in `llm_calls` with its step, model, duration and cost. The [Performance](#performance) numbers come from that table.

## Getting started

### Prerequisites

- Node 26 and pnpm
- Postgres 16 or later
- A CoinGecko API key (Analyst/Pro, or Demo with `COINGECKO_API_PLAN=demo`)
- An Anthropic API key, or a logged-in `claude` CLI
- `uv`, only for the speech service

### Install

```sh
scripts/install.sh            # pipeline, web and speech packages; NO_SPEECH=1 skips speech
cp .env.example .env          # fill in DATABASE_URL and COINGECKO_API_KEY at least; the web app reads it too
createdb fiber
pnpm fiber migrate
pnpm fiber seed               # entities: top coins, top 250 Solana ecosystem coins with pinned pools, treasury holders
```

### Load a sample

Fill the database with a small sample, then start the app. This is the bounded path we test:

```sh
pnpm fiber poll --once                     # fetch feeds, CoinGecko news and treasury transactions
pnpm fiber treasury backfill               # SOL treasury balances and pool closes
pnpm fiber extract --once --limit 20       # claims from new items (needs ANTHROPIC_API_KEY or the claude CLI)
pnpm fiber classify --backfill --limit 40  # tag claims with markets and tokens
pnpm fiber moves --backfill                # price the move after each claim, from CoinGecko only
pnpm web                                   # http://localhost:3100
```

Drop the `--limit` flags to work through the whole backlog. That takes longer and costs more.

## Configuration

Fiber reads `.env` at the repository root. The web app reads the same file.

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | Postgres connection string |
| `COINGECKO_API_KEY` | Yes | CoinGecko API key |
| `COINGECKO_API_PLAN` | No | `demo` for a free Demo key. Leave unset for Pro or Analyst keys |
| `ANTHROPIC_API_KEY` | No | Claude API key. Without it, Fiber calls a logged-in `claude` CLI |

Without `ANTHROPIC_API_KEY`, the extraction and classification steps call a logged-in `claude` CLI. The treasury pages and the price moves on existing claims need only the CoinGecko key.

## Running Fiber

To keep Fiber live, run `pnpm start`. It runs the web app and every pipeline loop (poll, speech, pipeline, moves, videos, plus the hourly classify, review, clean, enrich and avatars passes) in one terminal with prefixed logs, and restarts a service 10 seconds after it exits. To run some services alone, name them: `pnpm start poll pipeline`. Each service also writes `logs/<name>.log`.

Sector moves need `moves --watch`. It snapshots CoinGecko's category market caps every pass, and a fresh database has no earlier snapshots to measure from.

Stories: `pnpm fiber stories --since 2026-12-01 --once` files each eligible claim since that date into a story, retires stories idle for 3 days, merges duplicate stories (at most once a day) and writes a brief for each story with enough new claims. Without `--once` it loops every 30 seconds. `pnpm fiber pipeline` runs the same stages after `resolve`.

Other commands, all under `pnpm fiber <command>`:

| Command | Does |
|---|---|
| `stats`, `cost` | Counts and LLM spend |
| `tail` | Shows new extracted signals, or new items with `--items` |
| `eval`, `score`, `label` | Extraction evals against labelled sets |
| `review`, `review-set`, `review-eval` | Second-pass review of claims |
| `unmerge`, `undo`, `edit`, `revisions` | Fix resolution and claim mistakes |
| `treasury`, `stream`, `videos`, `verdicts` | Source-specific jobs |
| `enrich`, `avatars`, `images`, `profile` | Entity profiles and images |

## How the CoinGecko API is used

CoinGecko data is the measuring stick for every claim. Every number Fiber shows comes from code over CoinGecko responses. The AI never writes a number.

| Endpoint | Used for |
|---|---|
| `/coins/markets` (top coins, and `category=solana-ecosystem`) | The entity registry that triage matches claims against |
| `/coins/list?include_platform=true` | Solana mint addresses for registry coins |
| `/coins/{id}/market_chart/range` | Price before and after each claim, and its benchmark |
| `/coins/categories` | Sector market caps (Solana ecosystem, Solana memes, AI, DePIN, RWA, DeFi), snapshotted every 15 minutes for sector moves |
| `/coins/{id}` | Asset profiles (image, description) |
| `/news` | A news source in the feed |
| `/entities/list`, `/public_treasury/{id}/transaction_history` | Treasury companies as entities, their reported holdings changes, and the SOL treasury page |
| `/onchain/networks/solana/tokens/{mint}` and `/info` | On-demand long-tail Solana SPL mint lookup on `/solana` (price, FDV, 24h volume, holder count, top-10 concentration, GT score) |
| `/onchain/networks/solana/tokens/{mint}/pools` | Pins each Solana token's deepest USDC or SOL pool, and lists deepest DEX pools on `/solana` |
| `/onchain/networks/solana/pools/{pool}/ohlcv/{minute,hour,day}` | Prices for Solana tokens, and SOL/USD closes for treasury value splits |
| `/onchain/networks/solana/pools/{pool}/trades` | Recent DEX swaps and buy versus sell trade flow on `/solana` |
| `wss://stream.coingecko.com/v1` (`CGSimplePrice`, `OnchainOHLCV`) | Shared server-side WebSocket relayed to the browser over SSE (`/api/prices/stream`) so the API key never leaves the server |

Fiber was built and tested with an Analyst (Pro) key. `COINGECKO_API_PLAN=demo` switches every call to the free Demo API; the news and public-treasury endpoints may need a paid plan there.

Responses are cached in Postgres (`coingecko_cache`). Pages never call CoinGecko while rendering. Data is attributed to CoinGecko wherever it is shown.

## How Solana is used

- **Solana Hub (`/solana`).** A top-level destination combining an on-demand long-tail SPL mint inspector (`/api/solana/inspect`), SOL public treasury splits, Solana sector rotation, and pinned DEX pools with direct Solscan and GeckoTerminal links.
- **Solana onchain prices and DEX flow.** Each Solana token in the registry has its mint address and a pinned DEX pool. Moves after a claim about JUP, BONK or SOL itself come from that pool's onchain OHLCV, benchmarked against SOL. Any Solana SPL mint outside the top 250 can be inspected live for liquidity, buy/sell swap flow, and holder concentration.
- **Solana sectors.** Macro claims (rates, inflation, liquidity) are measured against SOL and the Solana ecosystem category, so you see what a Fed remark did to Solana and not only to BTC.
- **SOL treasuries.** For companies holding SOL, Fiber splits each change in treasury value into SOL added or removed versus SOL's price move, priced from the SOL/USDC pool on Orca.

## Accuracy rules

- A claim is shown only if its quote is found verbatim in the source (`isGrounded` in `src/extract.ts`).
- The classifier picks labels only from a fixed list, and labels are marked as Fiber's classification.
- Moves read "move after", never "caused", and always sit next to a benchmark. Each window edge takes the nearest price within one sampling step and at most a sixth of the window; a series coarser than half the window gives no move. In practice:
  - Solana pool tokens (minute candles), benchmarked against SOL, get every window.
  - Other coins, and SOL itself (benchmarked against BTC), get 15m and 1h only for claims less than a day old, since CoinGecko keeps five-minute prices for the last day only. Older claims show 24h and 7d. A 15m move can take a few passes to appear when CoinGecko's samples are unevenly spaced.
  - Sectors (15-minute snapshots) get 1h and longer.
  - A window is saved only once it has settled: its end, plus a sixth of the window (at most an hour), plus five minutes.
  - A feed item stamped exactly 00:00 UTC is treated as a date without a time and gets no move.
- A macro tag maps to crypto proxies through a fixed table in `src/move-math.ts`, not through the AI. Proxy moves are labelled "via <tag>".

## Performance

These are the core pipeline metrics. `scripts/metrics.ts` prints all three tables from `llm_calls`, `claims` and `logs/pipeline.log`:

```sh
node --env-file=.env scripts/metrics.ts 7    # window in days; run it on the prod box for prod numbers
```

The snapshot below is from prod (commit `8992022`) on 2026-12-10 at 05:30 UTC. Percentiles are nearest-rank for passes and interpolated (`percentile_cont`) for the database tables.

**LLM calls, last 7 days.** Seconds per call, from `llm_calls.duration_ms`.

| Step | Calls | p50 | p90 | p95 | p99 | Max | Error % | Cost $ |
|---|---|---|---|---|---|---|---|---|
| resolve | 7,695 | 2.2 | 4.8 | 5.6 | 8.3 | 14.2 | 0.0 | 52.14 |
| arguments | 5,209 | 2.9 | 4.6 | 5.3 | 6.9 | 13.3 | 0.4 | 64.76 |
| events | 3,186 | 2.0 | 3.2 | 3.9 | 5.0 | 8.8 | 0.0 | 1.10 |
| avatar | 1,308 | 3.8 | 5.5 | 6.2 | 7.7 | 8.7 | 0.2 | 0.77 |
| review | 450 | 3.1 | 5.3 | 5.9 | 7.2 | 8.1 | 0.0 | 2.97 |
| clean | 134 | 2.5 | 4.3 | 5.4 | 5.8 | 6.6 | 0.0 | 1.00 |

**Claim latency, last 24 hours.** Minutes between stages, per claim. `ingested` is the first `items.ingested_at` of the claim's episode.

| Stage | Claims | p50 | p90 | p95 | p99 |
|---|---|---|---|---|---|
| Published → ingested (poll) | 864 | 7.3 | 16.1 | 19.5 | 32.6 |
| Ingested → claim written (indexing) | 865 | 2.3 | 6.1 | 63.1 | 76.2 |
| Claim → first resolve call | 565 | 4.1 | 9.5 | 195.0 | 475.9 |
| Claim → events call | 777 | 4.5 | 6.3 | 6.6 | 6.9 |

Only claims that share an entity with an older claim get a resolve call, so that row counts fewer claims. The tails of the last two rows come from the pipeline's limit of 20 pairs per pass: a burst of claims queues behind it. Over 7 days the p95 and p99 of the first two rows are 1.7 to 3.5 days, because 828 of those 3,561 claims came from items more than a day old (backfill).

**Pipeline passes.** Seconds per phase over 148 passes, from `logs/pipeline.log` since 2026-12-09 15:00 UTC.

| Phase | p50 | p90 | p95 | p99 | Max |
|---|---|---|---|---|---|
| Arguing up to 20 episodes, 4 at a time | 6.0 | 13.0 | 15.0 | 19.8 | 20.0 |
| `pendingPairs` query before resolve | 288.8 | 354.9 | 358.4 | 371.8 | 375.0 |
| Resolve LLM calls (20 pairs) | 30.0 | 55.4 | 59.9 | 65.4 | 74.3 |
| Whole pass, including the 30 s pause | 364.2 | 431.3 | 437.4 | 451.3 | 451.5 |

**Known bottleneck.** About 80% of each pass is the `pendingPairs` SQL query in `src/pipeline/resolve.ts`, not the LLM. It rescores every same-entity claim pair with trigram `similarity()` on each pass, so it slows down as claims accumulate. Commit `88ad54c` fixes it and is not deployed yet. Measured on prod, read-only:

| `pendingPairs` variant | Pairs | Time |
|---|---|---|
| Deployed (`s.id::text = e.dst_id` join) | 362 | 365 s |
| Join on `dst_id::bigint`, full scan (now hourly) | 362 | 25.7 s |
| Incremental, only pairs with a claim newer than the last pass | 20 | 1.7 s |

After the deploy, the `pendingPairs` row above should fall to about 2 s, with a 25 s full sweep once an hour. A pass should then take about 1 minute, and the p50 of claim → first resolve should fall from about 4 minutes to under 1. Both are estimates until `scripts/metrics.ts` is rerun after the deploy.

## Testing

```sh
pnpm test                                  # pipeline tests in test/, run one file at a time
pnpm --dir web test                        # web tests in web/lib/
```

Tests that touch the database need a local Postgres at `DATABASE_URL`.

## Deployment

Every push to `main` that changes code runs `.github/workflows/deploy.yml`. It runs the tests, then deploys the commit to the AWS production server over SSH. Pushes that change only Markdown or `docs/` skip the deploy.

## Repository layout

| Path | Contents |
|---|---|
| `src/` | Pipeline CLI (`src/cli.ts`), ingest, extraction, classification and price moves |
| `src/pipeline/` | Argue, resolve, events and story stages |
| `prompts/` | Versioned prompts, one folder per LLM step |
| `db/migrations/` | Postgres schema, applied by `pnpm fiber migrate` |
| `registry/` | Seed entities and sources |
| `web/` | Next.js app |
| `speech/` | Speech-to-text service for live broadcasts |
| `eval/` | Extraction eval sets and runs |
| `scripts/` | Install, start, SSH and metrics scripts |
| `ops/` | Service units and the deploy script |
| `docs/` | Design docs, plans and diagrams |

## Documentation

- [How Fiber works](docs/how-it-works.md) explains every part of the system in depth, from the schema to the price-move math.
- [Speech service](speech/README.md) covers the transcription host.
- `docs/superpowers/specs/` and `docs/superpowers/plans/` hold the design specs and plans for each feature.

## What we built during the hackathon

The repository started on 2026-12-03, inside the 1 to 15 December build window. All code was written from then on; the git history has every commit. That includes:

- The ingest loops for news feeds, CoinGecko news, central-bank and regulator releases, treasury transactions and live broadcasts.
- Speech-to-text with speaker separation for live streams and YouTube videos.
- Claim extraction with verbatim grounding, review and the market classifier.
- Claim resolution into events and stories, with story briefs.
- Solana pool pinning and the price moves after each claim.
- The SOL treasury value split.
- The web app at [fiber.ag](https://fiber.ag) and its push-to-deploy pipeline.
