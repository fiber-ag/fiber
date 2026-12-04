# Fiber

Market intelligence from what people say. Fiber reads news feeds, central-bank and regulator releases, and live broadcasts, extracts verified claims, and tags each one with the markets and tokens it is about. Then it measures what those markets did next, using CoinGecko data and Solana DEX pools.

A Fed speaker says something bearish on rates at 18:21. Fiber shows the quote and who said it, tags it `rates ▼`, and fills in BTC, SOL and the Solana ecosystem category over the next 15 minutes, hour and day, each next to a benchmark.

Built for the CoinGecko Long Tail hackathon (Analytics, Data & Media track).

## Setup

You need Node 26, pnpm and Postgres 16+.

```sh
pnpm install && pnpm --dir web install
cp .env.example .env          # fill in DATABASE_URL and COINGECKO_API_KEY at least
createdb fiber
pnpm fiber migrate
pnpm fiber seed               # entities: top coins, top 250 Solana ecosystem coins with pinned pools, treasury holders
```

Fill the database, then start the app:

```sh
pnpm fiber poll --once        # fetch feeds, CoinGecko news and treasury transactions
pnpm fiber extract --once     # claims from new items (needs ANTHROPIC_API_KEY or the claude CLI)
pnpm fiber classify --backfill  # tag claims with markets and tokens
pnpm fiber moves --backfill   # price the move after each claim
pnpm fiber treasury backfill  # SOL treasury balances and pool closes
pnpm web                      # http://localhost:3000
```

To keep it live, run `pnpm fiber poll`, `pnpm fiber extract` and `pnpm fiber moves --watch` side by side. Each loops on its own.

Without `ANTHROPIC_API_KEY`, the extraction and classification steps call a logged-in `claude` CLI. The treasury pages and the price moves on existing claims need only the CoinGecko key.

## How the CoinGecko API is used

CoinGecko data is the measuring stick for every claim. Every number Fiber shows comes from code over CoinGecko responses; the AI never writes a number.

| Endpoint | Used for |
|---|---|
| `/coins/markets` (top coins, and `category=solana-ecosystem`) | The entity registry that triage matches claims against |
| `/coins/list?include_platform=true` | Solana mint addresses for registry coins |
| `/coins/{id}/market_chart/range` | Price before and after each claim, and its benchmark |
| `/coins/categories`, `/coins/categories/list` | Sector market caps (Solana ecosystem, Solana memes, AI, DePIN, RWA, DeFi) for sector moves, and the classifier's category labels |
| `/coins/{id}` | Asset profiles (image, description) |
| `/news` | A news source in the feed |
| `/entities/list`, `/public_treasury/{id}/transaction_history`, `/companies/public_treasury/solana` | Treasury companies as entities, their reported holdings changes, and the SOL treasury page |
| `/onchain/networks/solana/tokens/{mint}/pools` | Pins each Solana token's deepest USDC or SOL pool |
| `/onchain/networks/solana/pools/{pool}/ohlcv/{minute,hour,day}` | Prices for Solana tokens, and SOL/USD closes for treasury value splits |

Responses are cached in Postgres (`coingecko_cache`). Pages never call CoinGecko while rendering. Data is attributed to CoinGecko wherever it is shown.

## How Solana is used

- **Solana onchain prices.** Each Solana token in the registry has its mint address and a pinned DEX pool. Moves after a claim about JUP, BONK or SOL itself come from that pool's onchain OHLCV, benchmarked against SOL.
- **Solana sectors.** Macro claims (rates, inflation, liquidity) are measured against SOL and the Solana ecosystem category, so you see what a Fed remark did to Solana and not only to BTC.
- **SOL treasuries.** For companies holding SOL, Fiber splits each change in treasury value into SOL bought or sold versus SOL's price move, priced from the SOL/USDC pool on Orca.

## Accuracy rules

- A claim is shown only if its quote is found verbatim in the source (`isGrounded` in `src/extract.ts`).
- The classifier picks labels only from a fixed list, and labels are marked as Fiber's classification.
- Moves read "move after", never "caused", and always sit next to a benchmark. A sample may be at most a twelfth of the window away from each edge; coarser data shows no move.
- A macro tag maps to crypto proxies through a fixed table in `src/move-math.ts`, not through the AI. Proxy moves are labelled "via <tag>".

## Built during the hackathon

The repository started on 2026-12-03. Everything here was built from then on, including the ingest pipeline, livestream transcription, the market classifier, Solana pool pinning, the price moves and the SOL treasury page.

## Screenshots

TODO: add 2–4 screenshots (feed card with tags and moves, market tally, SOL treasury split).
