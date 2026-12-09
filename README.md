# Fiber

Market intelligence from what people say. Fiber reads news feeds, central-bank and regulator releases, and live broadcasts, extracts verified claims, and tags each one with the markets and tokens it is about. Then it measures what those markets did next, using CoinGecko data and Solana DEX pools.

On a live Fed broadcast, a speaker says something bearish on rates at 18:21. Fiber shows the quote and who said it, tags it `rates ▼`, and fills in what BTC and SOL did over the next 15 minutes, hour and day, each next to a benchmark. Feed claims (articles, releases) get the next hour, day and week. With `moves --watch` running, the Solana ecosystem category's market cap follows from the hour mark.

Built for the CoinGecko Long Tail hackathon (Analytics, Data & Media track).

[How Fiber works](docs/how-it-works.md) explains every part of the system in depth, from the schema to the price-move math.

## Setup

You need Node 26, pnpm and Postgres 16+.

```sh
pnpm install && pnpm --dir web install
cp .env.example .env          # fill in DATABASE_URL and COINGECKO_API_KEY at least; the web app reads it too
createdb fiber
pnpm fiber migrate
pnpm fiber seed               # entities: top coins, top 250 Solana ecosystem coins with pinned pools, treasury holders
```

Fill the database with a small sample, then start the app. This is the bounded path we test:

```sh
pnpm fiber poll --once                     # fetch feeds, CoinGecko news and treasury transactions
pnpm fiber treasury backfill               # SOL treasury balances and pool closes
pnpm fiber extract --once --limit 20       # claims from new items (needs ANTHROPIC_API_KEY or the claude CLI)
pnpm fiber classify --backfill --limit 40  # tag claims with markets and tokens
pnpm fiber moves --backfill                # price the move after each claim, from CoinGecko only
pnpm web                                   # http://localhost:3100
```

Stories: `pnpm fiber stories --since 2026-12-01 --once` files each eligible claim since that date into a story, retires stories idle for 3 days, merges duplicate stories (at most once a day) and writes a brief for each story with enough new claims. Without `--once` it loops every 30 seconds. `pnpm fiber pipeline` runs the same stages after `resolve`.

Drop the `--limit` flags to work through the whole backlog; that takes longer and costs more.

To keep it live, run `pnpm dev`. Turbo starts the web app and the poll, pipeline and moves loops, one pane each: arrow keys pick a service, `i` attaches to it, Ctrl-C stops all of them. One service alone is `pnpm svc:poll`. Each loops on its own. Sector moves need `moves --watch`: it snapshots CoinGecko's category market caps every pass, and a fresh database has no earlier snapshots to measure from.

Without `ANTHROPIC_API_KEY`, the extraction and classification steps call a logged-in `claude` CLI. The treasury pages and the price moves on existing claims need only the CoinGecko key.

## How the CoinGecko API is used

CoinGecko data is the measuring stick for every claim. Every number Fiber shows comes from code over CoinGecko responses; the AI never writes a number.

| Endpoint | Used for |
|---|---|
| `/coins/markets` (top coins, and `category=solana-ecosystem`) | The entity registry that triage matches claims against |
| `/coins/list?include_platform=true` | Solana mint addresses for registry coins |
| `/coins/{id}/market_chart/range` | Price before and after each claim, and its benchmark |
| `/coins/categories` | Sector market caps (Solana ecosystem, Solana memes, AI, DePIN, RWA, DeFi), snapshotted every 15 minutes for sector moves |
| `/coins/{id}` | Asset profiles (image, description) |
| `/news` | A news source in the feed |
| `/entities/list`, `/public_treasury/{id}/transaction_history` | Treasury companies as entities, their reported holdings changes, and the SOL treasury page |
| `/onchain/networks/solana/tokens/{mint}/pools` | Pins each Solana token's deepest USDC or SOL pool |
| `/onchain/networks/solana/pools/{pool}/ohlcv/{minute,hour,day}` | Prices for Solana tokens, and SOL/USD closes for treasury value splits |

Fiber was built and tested with an Analyst (Pro) key. `COINGECKO_API_PLAN=demo` switches every call to the free Demo API; the news and public-treasury endpoints may need a paid plan there.

Responses are cached in Postgres (`coingecko_cache`). Pages never call CoinGecko while rendering. Data is attributed to CoinGecko wherever it is shown.

## How Solana is used

- **Solana onchain prices.** Each Solana token in the registry has its mint address and a pinned DEX pool. Moves after a claim about JUP, BONK or SOL itself come from that pool's onchain OHLCV, benchmarked against SOL.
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

## Built during the hackathon

The repository started on 2026-12-03. Everything here was built from then on, including the ingest pipeline, livestream transcription, the market classifier, Solana pool pinning, the price moves and the SOL treasury page.

## Screenshots

TODO: add 2–4 screenshots (feed card with tags and moves, market tally, SOL treasury split).
