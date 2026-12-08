# Hackathon plan: CoinGecko Long Tail (Analytics, Data & Media)

Working plan for entering Fiber in the Superteam Earn track. Read this first when picking the work back up.

- Listing: https://superteam.fun/earn/listing/long-tail-analytics-data-and-media-with-coingecko-data
- Written: 2026-12-04. Council input: Claude Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon.

## Dates

| Date | What | Status |
|---|---|---|
| 2026-12-12 23:59 UTC | Free Analyst API key form closes | **Do now** |
| ~2026-12-15 | Submission deadline | Unverified. GPT Sol read it from the hackathon page; confirm on the listing |
| 2026-12-22 | Winners announced | |
| 2026-12-31 | Analyst plan access ends | Cached data must keep the demo alive after this |

## What the judges score

Track lens: "is the insight original and accurate, and would people share it?" Bar: "show what the numbers mean, not just the numbers."

1. **Usefulness:** a real problem for a specific user.
2. **CoinGecko data at work:** the data drives the product.
3. **Execution:** works end to end; a judge can run it from the README.
4. **Solana integration:** onchain data, wallets, payments, programs, Actions/Blinks.
5. **Design and demo:** clear UX, clear 3-minute story.

Hard rules:
- CoinGecko data must be core.
- Solana must be used.
- Built from Dec 1 (repo started Dec 3, OK).
- Leaked keys or fabricated results disqualify the entry.

## Positioning

**Fiber is market intelligence from what people say: every claim from feeds and live broadcasts is tagged with the markets and tokens it is about, then measured against what those markets did next, using CoinGecko data and Solana onchain pools.**

The shareable unit: "Jordan Rizzuto, bearish on rates, 18:21 on Bloomberg → BTC −0.8%, SOL −1.4%, Solana DEX volume ×1.6 in the next hour."

Macro feeds stay. They are inputs that move crypto. The classifier and the price-move step connect them to CoinGecko and Solana.

## Decisions

- **Solana use: CoinGecko onchain data for Solana** (token mint → DEX pools → OHLCV, volume, liquidity), plus the SOL public-treasury data. No wallet-connect, Blinks, onchain attestation or USDC paywall; the council agreed judges see through them. A "share receipt" Blink is allowed only if day 9 has nothing else left.
- **Code computes every number; the AI never does.** The AI extracts grounded quotes (`isGrounded()` in `src/extract.ts`) and picks labels from a closed list. Prices, moves, P&L and value splits come from code over CoinGecko responses.
- **Say "move after", never "caused".** Always show a benchmark next to the move.
- **Cache CoinGecko responses in Postgres.** Pages never call the API while rendering.
- **Keep the macro feeds**, but make the default view Solana/crypto and put macro behind a tab or filter.
- **Livestream transcription stays local.** Run it locally to fill the DB. Don't host it, and don't make judges run Python, Whisper or yt-dlp.
- **Shelve `src/enrich.ts` (Wikipedia profiles).** Use CoinGecko `image` and `description` instead.

## Phase 0: fixes (day 1)

1. **Treasury mapper mislabels changes.** `treasurySignal` (`src/coingecko.ts:44`) calls every positive row "bought" and shows a generated sentence as a quote. A balance rise can include staking rewards; Forward Industries is the test case, at +226,396 SOL "and equivalents" over 40 days.
   - Fix: neutral wording ("reported holdings rose by …").
   - Keep `quote` empty or mark it as data, not speech.
   - Keep the balance date and the disclosure date separate.
2. **Judges can't run the AI step.** `src/llm.ts:28` spawns the local `claude` CLI. Add a direct HTTP path for when `ANTHROPIC_API_KEY` is set.
3. **Commit or shelve the uncommitted work** (`src/enrich.ts`, `008_entity_profiles.sql`, `src/cli.ts`).
4. **Day-1 API checks:**
   - `/companies/public_treasury/solana` returns SOL holders.
   - `/onchain/networks/solana/pools/{pool}/ohlcv/minute` reaches back far enough for backfill.

## Phase 1: Solana in the registry (day 1–2)

- Seed assets from `/coins/markets?category=solana-ecosystem`, storing `platforms.solana` mint addresses in entity meta (`src/registry.ts`).
- For each mint, pick and pin its main pool via `/onchain/networks/solana/tokens/{mint}/pools` (highest liquidity, USDC or SOL quote).
- Add Solana-native sources to `registry/sources.json`: Solana Foundation, Helius, Jupiter, the Lightspeed YouTube channel, and CoinGecko news.

## Phase 2: market classifier (day 2–3)

Tags each signal with the markets and tokens it is about, and the direction.

- **A separate pass over finished signals, not extra fields in extraction.** This lets it backfill the existing 362 signals without re-extracting.
- **Input:** statement, quote, linked entities, source.
- **Output:** `[{ target, direction }]`. `direction` is `up`, `down` or `neutral`.
- **`target` must come from a closed list**, as `buildSchema` does for entities (`src/prompt.ts`):
  - Macro markets: `rates`, `inflation`, `equities`, `credit`, `usd`, `oil`, `labor`, `liquidity`.
  - Crypto assets: CoinGecko ids from the registry.
  - Sectors: CoinGecko categories (`solana-ecosystem`, `solana-meme`, `ai-agents`, `depin`, …).
- **A fixed table in code maps macro topics to crypto proxies.** The AI never invents a crypto link:
  ```
  rates, usd, liquidity, inflation → bitcoin, solana, cat:solana-ecosystem
  equities                         → bitcoin, solana
  credit, labor, oil               → bitcoin
  ```
- Prompt in `prompts/classify/v1.md`, versioned like `prompts/extract/`.
- **Migration `009_signal_markets.sql`:**
  ```sql
  create table signal_markets (
    signal_id   text not null references signals(id) on delete cascade,
    target      text not null,      -- 'rates' | 'coin:solana' | 'cat:solana-meme'
    direction   text not null check (direction in ('up', 'down', 'neutral')),
    prompt_version text not null,
    primary key (signal_id, target)
  );
  ```
- **CLI:** `fiber classify [--backfill] [--source X]`, added to the poll loop.
- **UI:** tags on `SignalCard`, and the per-topic ▲/▼/● tally view (as in the current Bloomberg session screenshot).
- **Wording in the UI:** label tags as Fiber's classification, not fact.

## Phase 3: SOL treasury page (day 3–5)

The sponsor's own example idea, built on data `ingestTreasury` already pulls.

- **Data sources:**
  - Discovery: `/companies/public_treasury/solana`.
  - History: `/public_treasury/{id}/transaction_history?coin_ids=solana`.
  - SOL/USD daily closes from the pinned SOL/USDC pool via `/onchain/networks/solana/pools/{pool}/ohlcv/day`.
- **Value split (GPT Sol):** between two reported balances, show two bars that add up to the estimated change in value:
  - Change in units × ending price (SOL added or removed).
  - Starting units × change in price (SOL's price move).

  This answers "how can a company add SOL while its treasury loses dollar value?"
- **Next to it:** the company's executives' verified statements from the signal feed.
- **Scope:** five issuers, including one that reduced its position. Check each demo row against its filing.
- **Where it goes:** `web/app/companies/[id]/page.tsx` plus a `/treasuries` list. Cut the risk score unless there is time left.

## Phase 4: price move after each claim (day 6–7)

- **Migration `010_signal_moves.sql`:** one row per signal, target and window. Store the start price, end price, % move, benchmark % move, and the data source (`coins` or `onchain:{pool}`).
- **Windows:**
  - Stream claims: +15m, +1h, +24h, starting at the moment in the transcript.
  - Feeds: +1h, +24h, +7d, starting at publish time.
- **Data sources:**
  - Coins: `/coins/{id}/market_chart/range`.
  - Solana tokens: pool OHLCV (minute or hour).
  - Sectors: `/coins/categories` snapshots.
- **Benchmark:** SOL vs BTC; Solana tokens vs SOL.
- **No exact timestamp means no move shown.** Never estimate one.
- **UI:**
  - A strip on `SignalCard`.
  - A `/signals/[id]` permalink.
  - A `next/og` share card with "Data: CoinGecko".

## Stretch, only if day 7 lands

- **Speaker/topic track record:** hit rate of direction vs the move after, per person and topic. Needs enough data first.
- **Daily note:** the AI writes the prose, but every digit must come from the DB. Reject output containing a number not in the DB.
- **Solana trending pools annotated with matching signals.**

## Deploy and submit (day 8–10)

- Hosting: Next.js on Vercel, Postgres on Neon, ingest + classify + moves on a cron every 15 min (GitHub Action or small VM). Show a "last refreshed" timestamp.
- Keys server-only, never `NEXT_PUBLIC_`. Scan git history for secrets before making the repo public.
- **README:**
  - Setup steps, tested from a fresh clone.
  - `.env.example`.
  - The "How CoinGecko API is used" section, listing every endpoint used.
  - The "How Solana is used" section.
  - 2–4 screenshots.
  - What was built from Dec 1.
- CoinGecko attribution on every number, chart and OG image, plus the layout footer.
- Video, 3 minutes or less, on YouTube, Loom or X.

## Day plan

| Day | Date | Work |
|---|---|---|
| 1 | Dec 5 | Phase 0 fixes, API checks, Solana registry seed |
| 2 | Dec 6 | Pool pinning, Solana sources, classifier migration + prompt |
| 3 | Dec 7 | Classifier CLI, backfill, tags in UI; start treasury data |
| 4 | Dec 8 | Treasury backfill for 5 issuers, SOL candles, value-split math + test |
| 5 | Dec 9 | Treasury page UI, linked exec statements |
| 6 | Dec 10 | Price-move tables + job (coins and onchain paths) |
| 7 | Dec 11 | Price-move strip, permalink, OG card, Solana-first default view |
| 8 | Dec 12 | Deploy, cron, attribution pass |
| 9 | Dec 13 | README, `.env.example`, clean-clone test, screenshots, record video |
| 10 | Dec 14 | Buffer and submit |

## 3-minute demo

- **0:00–0:20:** Hook: "Everyone talks markets. Fiber shows what the market did after they spoke."
- **0:20–1:00:** Live feed. A Bloomberg or Fed livestream claim lands with a verified quote, speaker and tags (`rates ▼`), then the price-move strip fills in: BTC, SOL and Solana DEX volume over +1h.
- **1:00–1:40:** Per-topic and per-speaker tally. Click a speaker to see their claims and what followed.
- **1:40–2:20:** SOL treasury page. The value split shows how much came from SOL added vs SOL's price, next to what the CEO said. Open the filing and the pool to show where each number comes from.
- **2:20–2:45:** Share a claim card into a newsletter draft. CoinGecko attribution is visible.
- **2:45–3:00:** Pipeline: feeds and streams → grounded extraction → classifier → CoinGecko and Solana pool data. Run it from the README.

## Risks

| Risk | Mitigation |
|---|---|
| Fabricated results (disqualification) | Show only grounded quotes; code computes every number; tags labelled as classification |
| Implying causation | "Move after" plus a benchmark; no moves without an exact timestamp |
| Wrong entity or token mapping | Attach moves only on an exact CoinGecko id or mint; otherwise show "no data" |
| Treasury mislabels | Phase 0 fix; check demo rows against filings |
| Judge can't run it | HTTP LLM path; seeded DB; livestreams optional in the README |
| Key leak | Server-only env vars, `.env.example`, secret scan before going public |
| Feed reads as a macro wire | Solana/crypto default view; macro tab |
| Thin data | Backfill 30–60 days of Solana news and treasury history early |

## Open questions

- Confirm the submission deadline (Dec 15?).
- Where do the screenshot's topic tags (rates, treasuries, equities) come from? They aren't on any local branch. Reuse that code if it exists, or Phase 2 produces them.
- Does the treasury endpoint cover enough SOL issuers? Check on day 1.
