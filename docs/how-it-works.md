# How Fiber works

Fiber turns what people say into market data. It reads news feeds, central-bank and regulator releases, CoinGecko news, public-treasury filings and live YouTube broadcasts. It pulls out claims that are quoted word for word from the source. It tags each claim with the markets it is about, and then it measures what those markets did next against a benchmark.

This page explains every part of the system, from the database schema to the pixel that shows a price move. It is written for the engineer who will run, change or debug Fiber. The [README](../README.md) covers setup and the product pitch. This page covers how it works and why.

Every fact here was read from the code at commit `215573d` (2026-12-04). Citations are `path:line`. Where a statement comes from the live database on one machine instead of the code, it says so. Each part ends with **Known gaps**: behaviour that is surprising, inconsistent or unfinished. Read those before you change the part.

## Contents

- [The system at a glance](#the-system-at-a-glance)
- [The life of one claim](#the-life-of-one-claim)
- [The rules the design protects](#the-rules-the-design-protects)
- [Part 1. Ingest, registry and storage](#part-1-ingest-registry-and-storage)
- [Part 2. Live broadcasts: transcription and stream ingest](#part-2-live-broadcasts-transcription-and-stream-ingest)
- [Part 3. The LLM pipeline](#part-3-the-llm-pipeline)
- [Part 4. Price moves after claims](#part-4-price-moves-after-claims)
- [Part 5. The web app](#part-5-the-web-app)
- [Reference: environment variables](#reference-environment-variables)
- [Reference: where to look for what](#reference-where-to-look-for-what)

## The system at a glance

Fiber is four long-running loops, one web server and one speech receiver around one Postgres database. A separate Python service on a GPU host does speech-to-text and pushes what it transcribes to Fiber.

![Fiber system overview: three loops feed one Postgres database from feeds, the speech service, Claude and the CoinGecko API; the web app reads it.](diagrams/system-overview.svg)

Arrows show where data is written. Every loop also reads Postgres. [Open the diagram as a page](diagrams/system-overview.html).

| Process | Command | Cadence | Writes |
|---|---|---|---|
| Poller | `pnpm fiber poll` | one pass, then 60 s sleep | `items`, `item_mentions`, `stream_*`, treasury `signals`, `sources.polled_at` |
| Extractor | `pnpm fiber extract` | one pass, then 30 s sleep | `llm_calls`, `signals`, `signal_entities`, `entity_profiles`, `signal_markets`, `stream_speakers` |
| Mover | `pnpm fiber moves --watch` | one pass, then 5 min sleep | `signal_moves`, `coingecko_cache` (including sector snapshots) |
| Speech receiver | `pnpm fiber speech serve` | per push, every 5 s | `stream_sessions`, `stream_segments`, `session_voices`, `speech_host` |
| Speech service | `fiber-speech` on the GPU host | continuous, 30 s audio chunks | its own SQLite file |
| Web | `pnpm web` | per request | `labels` only |

On the Mac, launchd keeps the poller and the extractor alive (`ops/ag.fiber.poll.plist`, `ops/ag.fiber.extract.plist`). Nothing keeps the mover alive. Run it by hand.

The loops never call each other. Each one reads what the previous one left in Postgres and records what it has done, so each can crash, restart or run twice without harm. A loop knows an item is done because a row exists: an `llm_calls` row with `step = 'extract'`, a `signal_markets` row, a `signal_moves` row for that window. That one choice explains most of the schema.

## The life of one claim

Follow one sentence from a Bloomberg live broadcast to a card on the home page.

1. **Capture.** Every 5 s the speech service on the GPU host posts to Fiber's `/speech/sync`, and the answer lists the stream sources. The service sees `bloomberg-live` there with no session running, checks with yt-dlp that the video is live, and starts a session. It pipes the audio through ffmpeg as 16 kHz mono PCM.
2. **Transcribe.** Every 30 s of audio, faster-whisper writes words with timestamps. pyannote splits the last 60 s by voice. A registry of voice embeddings keeps each voice on one label (`S1`, `S2`) across chunks. Segments go into SQLite with a gapless `seq`.
3. **Push.** On its next sync, the service sends the segments after the last `seq` that Fiber acknowledged. `fiber speech serve` stores them in `stream_segments` and answers with the new highest `seq`.
4. **Window.** When the stream clock passes 90 s after the first pending segment, `windowStreams` joins those segments into one item. The body has one line per speaker turn, such as `[01:02 S2] Powell signalled rates stay higher for longer`. The alias regex finds `Powell` and the Federal Reserve. The item is triaged `in`, with those two entities as candidates.
5. **Name the voice.** `fiber extract` picks up the item. A new name appears in the transcript, so the extractor asks Sonnet who `S2` is. The answer is kept only if its evidence is a verbatim line that contains the name. Now `S2 = Guy Johnson, Bloomberg anchor`.
6. **Extract.** Sonnet reads the window, the candidate entities and the claims already known from the last 7 days. It returns a claim with a statement, a verbatim quote, entities, kind, polarity and flags.
7. **Ground.** `isGrounded` checks that the quote appears in the source text after Unicode and punctuation normalization. A claim that fails is stored as `unverified` and hidden. A claim that restates a known one is stored as `duplicate` and hidden. This one passes and is stored as `ok`. Its speaker is the voice whose turn holds the quote, not the model's guess.
8. **Classify.** Haiku picks market tags from a fixed list. Here it picks `rates ▲`, which means hawkish.
9. **Measure.** `fiber moves` expands `rates` through a fixed code table to BTC, SOL and the Solana ecosystem sector. It finds the exact second the quote was spoken from the segment timestamps. After each window (15 m, 1 h, 24 h) has settled, it prices each target before and after, prices a benchmark over the same span, and saves the move with `via = 'rates'`.
10. **Show.** The web app's SSE route sees a new `signals.id` within 3 s and pushes the card to every open feed. The card shows the quote, "said by Guy Johnson", the tag `Rates ▲`, and a strip of moves such as `BTC via rates +1h −0.42% · ETH −0.31%`. Each move is labelled "move after", never "caused".

A news article takes the same path from step 6 onward. It arrives through `fetchFeed` instead of the speech service. It can be dropped as a repeat of another outlet's story (title similarity ≥ 0.6 within 48 h) or screened by a cheap Haiku gate first. Feed claims get 1 h, 24 h and 7 d windows instead of 15 m, 1 h and 24 h.

Treasury filings skip the LLM entirely. Code writes the claim text from CoinGecko's numbers.

## The rules the design protects

These rules come from the README's accuracy section. The code enforces each one in a specific place. When you change Fiber, these are the things not to break.

- **No number is written by the AI.** Prices, moves, treasury values and benchmarks come from code over CoinGecko responses. The LLM writes only claim text and picks labels from closed lists.
- **A claim shows only if its quote is in the source.** `isGrounded` in `src/extract.ts` is the gate. The prompt says "shorter and exact beats longer and tidy" because an inexact quote loses the claim.
- **Labels come from a fixed list.** Classify can pick only from 8 macro markets, 6 sectors and the coins linked to the claim. Code validates the answer again after the model's JSON schema.
- **Macro tags map to crypto through code.** `rates` becomes BTC, SOL and the Solana ecosystem through the table in `src/move-math.ts`. The model never chooses a proxy.
- **A move is "after", always beside a benchmark.** No move is saved without a benchmark measured over the same window. A window is saved only once it has settled, and a saved move is never updated.
- **Edges must be close to real samples.** Each window edge takes the nearest price within one sampling step and at most a sixth of the window. A series coarser than half the window gives no move. A feed item stamped exactly 00:00 UTC is treated as a date without a time and gets no move.
- **Pages never call CoinGecko.** The web app reads Postgres only. Every CoinGecko response the moves job uses is cached in `coingecko_cache`.

## Part 1. Ingest, registry and storage

Scope: the CLI, the database schema, the sources registry and poll loop, the entity registry and its seed, profile enrichment, the CoinGecko client and cache, the public-treasury pipeline, cross-source story dedup, and the launchd jobs. Every claim below cites `path:line` in the repo at commit `215573d`.

Live-database observations (marked **live**) come from read-only `psql` queries against `postgres://localhost:5432/fiber` on 2026-12-04. They describe one machine's state, not what the code guarantees.

---

### 1. CLI (`src/cli.ts`)

Entry point: `pnpm fiber <cmd>` runs `node --env-file=.env src/cli.ts` (`package.json:9`). Node runs the `.ts` file directly, with no build step (`engines.node >= 26`, `package.json:5-7`). The CLI makes one `pg.Pool` (`src/cli.ts:302`) and always closes it with `db.end()` in a `finally` block (`src/cli.ts:397-399`). Flags are parsed by hand. `flag(args, name)` returns the token after `name` (`src/cli.ts:296-299`), and boolean flags are checked with `args.includes(...)`.

| Command | Flags / args | What it does | Cite |
|---|---|---|---|
| `migrate` | none | Runs `migrate(db)` and prints `applied a, b` or `up to date`. | `cli.ts:305-309` |
| `seed` | none | Runs `seed(db)`, which rebuilds entities and aliases and upserts sources, then prints the entity and alias counts. | `cli.ts:310-314` |
| `enrich` | `[ID...]`, `--all`, `--force` | Builds profiles for entities. Bare args are entity ids. `--all` includes entities that have no signal. `--force` refetches entities that already have a profile. Prints found / not found / failed counts. | `cli.ts:315-322` |
| `poll` | `--once` | `pollOnce`, or `pollForever` (every 60 s). | `cli.ts:323-325` |
| `extract` | `--once`, `--limit N`, `--prompt vN`, `--source ID` | With `--once`: `extractOnce({limit, version, source})` plus a summary report. Without it: `extractForever({limit, version})`. **`--source` is ignored in forever mode.** | `cli.ts:326-333` |
| `classify` | `--backfill`, `--source ID`, `--limit N`, `--prompt vN` | One pass of `classifyOnce`. It has no forever mode. | `cli.ts:334-343` |
| `tail` | `--items`, `--all`, `--prompt vN` | `--items` streams items, triaged-in only unless `--all`. Otherwise it streams signals for one prompt version (default: the current `loadPrompt().version`), `ok` only unless `--all`. It prints the last 30 rows, then polls every 5 s. | `cli.ts:344-347`, `46-64`, `104-114` |
| `label` | `--prompt vN` | Interactive TTY labeller. Keys: `y` show, `n` hide, `m` show+major, `d` duplicate, `s` skip, `q`/Ctrl-C quit. It writes rows to `labels`. | `cli.ts:140-197`, `348-350` |
| `score` | none | For each extract prompt version: calls, errors, mean ms, ok/unverified/duplicate shares, and precision / major precision / major recall / duplicate rate against `labels`. | `cli.ts:199-223`, `351-353` |
| `eval` | `<variant> [--n N] [--append] [--t T]` | Hands off to `evalCommand`. Variants in code: `set`, `dedup`, `v2`, `v2-nothink`, `v2-cli`, `v4-cli`, `v5-cli`, `v6-cli`, `gate`, `gate-unreferenced`, `batch`, `stream90`, `stream180`, `report` (`src/eval.ts:693-716`, `203`). The usage string lists only `set | v2 | report`. | `cli.ts:354-356` |
| `stats` | none | Items per source with in/out counts and % in, then the top 15 entities in the last 24 h by `item_mentions`. | `cli.ts:116-138`, `357-359` |
| `cost` | `--hours N` (default 24) | LLM cost by step and model from `llm_calls.usage` (fresh / cache write / cache read / output tokens), plus funnel counts: triaged-in items, repeat stories, gate yes/no, ok and major signals, $ per ok signal. | `cli.ts:261-294`, `360-362` |
| `speakers` | `[SESSION]` / `backfill` | `backfill` runs `backfillSpeakerLabels`. Otherwise it picks the given or latest session and lists its labels with the names the stream box gave them. | `cli.ts` |
| `treasury backfill` | `[TREASURY_ID...]` | `backfillTreasury(db, ids or DEMO_ISSUERS)`. Any other subcommand throws a usage error. | `cli.ts:366-374` |
| `speech` | `serve`, `on SOURCE`, `off SOURCE`, `list` | `serve` receives the GPU host's pushes on `127.0.0.1:3200` (`serveSpeech`). `on`/`off` flip `sources.speech` for a stream source and throw for any other source (`setSpeech`). `list` prints every stream source with its switch and its live session (`speechList`). | `cli.ts`, `src/speech.ts` |
| `stream` | `stop <session-id>`, `status` | `stop` asks the GPU host to stop a session on its next sync. `status` shows the host's last sync and every session (`src/speech.ts:179-210`). | `cli.ts:681-687` |
| `videos` | `add URL [--images]`, `rerun VIDEO_ID [--images]`, `cancel VIDEO_ID`, `queue`, `sync`, `report` | Video runs on the stream box (Part 2, section 3.7), the only way a YouTube video comes in. `add` queues one YouTube link (`addLink`); `--images` asks the box to read on-screen name captions too. A link already waiting keeps its place; a failed or cancelled one is queued again with three fresh tries. `rerun` queues a fetched one again (with the picture option it had, unless `--images` is given), for instance after the naming improved; it keeps its old session until the new run is fetched. `cancel` takes a waiting or running link out of the plan, and the box stops its run. `queue` lists every link run with its state. `sync` is the hourly service pass: it reviews and scores the claims extracted from videos, and fetches nothing. | `cli.ts`, `src/videos/links.ts` |
| `moves` | `--backfill`, `--watch` | `computeMoves(db, now, backfill)`, imported lazily. `--watch` repeats every 5 min. | `cli.ts:383-392` |
| *(none / unknown)* | none | Prints usage. Exit code is 1 for an unknown command and 0 when no command is given. | `cli.ts:393-396` |

Display conventions: `C` holds ANSI colours per entity type (`asset` yellow, `person` magenta, `org` cyan; `cli.ts:15-18`). Signal arrows are ▲/▼/• (`cli.ts:92`). The `tail --items` cursor stays as `ingested_at::text` plus `id`, so Postgres microseconds survive the round trip (`cli.ts:50-53`).

#### Environment variables read anywhere in scope

| Var | Read at | Default / effect |
|---|---|---|
| `DATABASE_URL` | `src/db/pool.ts:5` | `postgres://localhost:5432/fiber` |
| `COINGECKO_API_KEY` | `src/coingecko-api.ts:14`, `src/enrich.ts:108` | Required; `cgHeaders()` throws when it is missing. |
| `COINGECKO_API_PLAN` | `src/coingecko-api.ts:5` | `demo` → Demo host and header; anything else → Pro. |
| `ANTHROPIC_API_KEY` | `src/llm.ts:141` | Missing → the logged-in `claude` CLI is used. |
| `FIBER_WINDOW_S` | `src/poll.ts:93-97` | Stream window span in seconds, default 90; values below 30 or non-numeric throw. |
| `FIBER_DEDUP`, `FIBER_GATE`, `FIBER_EXTRACT_THINKING`, `FIBER_BATCH` | `src/extract.ts:217-225` | Extraction levers: `'0'` is off, any other value is on. Defaults: dedup on, gate on, thinking on, batch off. |
| `SPEECH_TOKEN`, `SPEECH_PORT` | `src/speech.ts:138-139` | `fiber speech serve` throws without the token. Port defaults to 3200. |
| `FIBER_ADMIN_TOKEN` | `web/lib/admin.ts` | The web app's operator token. Unset, admin is off: `/api/admin/login` answers 404 and the speech toggle 403. Generate it with `openssl rand -hex 32`. |
| `FIBER_EVAL_BUDGET_USD`, `FIBER_EVAL_GATE_RUN` | `src/eval.ts:20,23` | Defaults: 8 and `gate`. |
| `TEST_DATABASE_URL` | `test/poll.test.ts:10` | Defaults to `postgres://localhost:5432/fiber_test`. |

`.env.example` lists only `DATABASE_URL`, `COINGECKO_API_KEY`, `COINGECKO_API_PLAN` and `ANTHROPIC_API_KEY` (`.env.example:1-9`).

---

### 2. Database schema

#### Migration runner (`src/db/migrate.ts`)

- On every run it executes `create table if not exists migrations (name text primary key, applied_at timestamptz not null default now())` (`migrate.ts:7`).
- Pending files are the `*.sql` files in `db/migrations/` whose **full filename** is not yet in `migrations`, sorted with JavaScript's default lexical `.sort()` (`migrate.ts:8-9`).
- Each file runs in its own transaction on a dedicated client: `begin`, the file's SQL, `insert into migrations`, then `commit`, or `rollback` and rethrow on error (`migrate.ts:10-23`). Files after a failing one do not run.
- No advisory lock is taken, and no checksum is stored. Because the key is the filename, renaming an applied file re-runs it, and editing an applied file has no effect.

**Number collisions.** Five numbers are used twice: `005`, `006`, `009`, `010` and `011`. Tracking is by filename, so both files of each pair apply. On a fresh database, lexical sort orders each pair as follows:

| # | First | Second |
|---|---|---|
| 005 | `005_source_about.sql` | `005_stream_speakers.sql` |
| 006 | `006_coingecko_source.sql` | `006_llm_cost.sql` |
| 009 | `009_signal_attribution.sql` | `009_signal_markets.sql` |
| 010 | `010_signal_moves.sql` | `010_source_polled.sql` |
| 011 | `011_entity_roles.sql` | `011_treasury_splits.sql` |

No pair depends on its partner, so either order works on a fresh database. However, the runner applies any unapplied file whatever its number. On the **live** database the `applied_at` order was: 001, 002, 003, 004, 005_source_about, 005_stream_speakers, 006_coingecko_source, 007, 008, **006_llm_cost**, **011_treasury_splits**, 009_signal_attribution, 010_source_polled, 011_entity_roles, 009_signal_markets, 010_signal_moves, 012, 013, 014. These files came in from parallel branches, and the runner applies whatever is missing. Numbers do not guarantee order.

#### Tables after all migrations

**`migrations`**: `name text pk`, `applied_at`. Created by the runner, not by a migration file.

**`entities`** (001)
- `id text pk`. Prefixes in use: `cg:<coingecko id>` for assets, `o:<slug>` for orgs, `p:<slug>` for people.
- `type text not null check in ('asset','person','org')`
- `name text not null`, `meta jsonb not null default '{}'`, `created_at timestamptz default now()`
- `meta` keys written by code: assets have `symbol`, `coingecko_id`, `market_cap_rank`, and optionally `platforms.solana` (mint) and `solana_pool`. Treasury holders have `coingecko_treasury_id`, `ticker`, `country`. Hand-written entries have `wikidata`, `x_handle`, and sometimes `coingecko_treasury_id`.

**`entity_aliases`** (001)
- `entity_id text references entities`, `alias text`, `mode text check in ('word_ci','exact_cs')`
- PK `(entity_id, alias)`. The same alias text can belong to several entities.

**`sources`** (001, extended by 003, 005, 006, 007, 010)
- `id text pk`, `kind text not null`, `url text not null`, `tier smallint not null`
- `kind` check: `('rss')` in 001 → `+ 'stream'` in 003 → `+ 'coingecko'` in 006_coingecko_source → `+ 'treasury'` in 007. Each step drops and re-adds `sources_kind_check`.
- `about text references entities`: the publisher entity (005_source_about).
- `extract text not null default 'always' check in ('always','gate')` (006_llm_cost).
- `polled_at timestamptz`, `poll_error text` (010_source_polled).

**`items`** (001, extended by 005_stream_speakers, 006_llm_cost)
- `id text pk`: a sha256 hex digest (see §3.5).
- `source_id text not null references sources`, `url text not null`, `title text not null`, `body text not null`
- `published_at timestamptz` (nullable), `ingested_at timestamptz not null default now()`
- `triage text not null check in ('in','out')`
- `stream_session_id uuid references stream_sessions` (005_stream_speakers). The same migration backfills it by matching each item's `published_at` to the latest session of the same source that started within 1 s before it (`005_stream_speakers.sql:17-28`).
- `story_of text references items`: set when extract's dedup marks the item as a repeat (006_llm_cost).
- Indexes: `items_ingested_at (ingested_at)` (001); partial `items_stream_session_published (stream_session_id, published_at) where stream_session_id is not null` (013).

**`item_mentions`** (001)
- `item_id references items`, `entity_id references entities`, `alias text not null`
- PK `(item_id, entity_id)`; index `item_mentions_entity (entity_id)`.
- `alias` holds the matched alias text, `source:<source_id>` for a publisher-implied mention (`src/triage.ts:42`), or `'coingecko'` for treasury items (`src/coingecko.ts:125`).

**`llm_calls`** (002)
- `id bigserial pk`, `item_id text references items` (nullable), `step text`, `prompt_version text`, `model text`, `input text`, `output jsonb`, `error text`, `duration_ms int`, `usage jsonb`, `created_at`
- Index `llm_calls_item (item_id, step, prompt_version)`.
- Steps seen in code: `extract`, `gate`, `roles`, `activities` (enrich), plus classify and speakers outside this scope.

**`signals`** (002, extended by 005_stream_speakers, 007, 009_signal_attribution)
- `id bigserial pk`, `item_id not null references items`, `call_id bigint references llm_calls`. The column was `not null` until 007 dropped it, so treasury signals carry no call.
- `statement text`; `kind check in ('announcement','metric','roadmap','opinion','fact')`; `polarity check in ('bullish','bearish','neutral','none')`
- `specific`, `novel`, `major` (booleans, not null); `speaker_entity_id references entities`; `quote text not null`; `quote_verified bool`
- `status check in ('ok','unverified','duplicate')`, `created_at`
- `speaker_label text` (005_stream_speakers)
- `attribution text check in ('primary','reported')`, null before prompt v6 (009_signal_attribution)
- Index `signals_item (item_id)`.

**`signal_entities`** (002): `signal_id references signals`, `entity_id references entities`, `role check in ('subject','mentioned')`. PK `(signal_id, entity_id)`; index `signal_entities_entity (entity_id)`.

**`labels`** (002): `signal_id bigint pk references signals`, `show`, `major`, `duplicate default false`, `note`, `labeled_at`.

**`stream_sessions`** (003, extended by 004, 005_stream_speakers)
- `id uuid pk default gen_random_uuid()`, `source_id references sources`, `video_id`, `started_at` (nullable), `status check in ('starting','live','stopped','error')`, `error`, `asr_model`, `created_at`
- `remote_id text unique`, `last_seq bigint not null default 0` (004)

**`stream_segments`** (003, extended by 004)
- `id bigserial pk`, `session_id uuid references stream_sessions`, `t0`, `t1` (double precision, seconds), `text`, `windowed bool default false`, `created_at`
- `speaker text`, `seq bigint`, unique `stream_segments_session_seq (session_id, seq)` (004)
- Partial indexes: `stream_segments_pending (session_id, t0) where not windowed` (003) and `stream_segments_windowed (session_id, t0) where windowed` (013).

**`stream_speakers`** (005_stream_speakers): `session_id references stream_sessions`, `label`, `name not null`, `role`, `entity_id references entities`, `evidence not null`, `call_id references llm_calls`, `updated_at`. PK `(session_id, label)`.

**`entity_profiles`** (008, extended by 011_entity_roles)
- `entity_id text pk references entities`, `source check in ('wikipedia','coingecko','none')`, `headline`, `summary`, `image_url`, `url`, `website`, `fetched_at default now()`
- `roles jsonb not null default '[]'` (011_entity_roles)
- The table sits apart from `entities.meta` because seed overwrites `meta` on every run (`008_entity_profiles.sql:1`).

**`signal_markets`** (009_signal_markets): `signal_id references signals on delete cascade`, `target text`, `direction check in ('up','down','neutral')`, `prompt_version`. PK `(signal_id, target)`; index `signal_markets_target (target)`.

**`signal_moves`** (010_signal_moves, extended by 013)
- `signal_id references signals on delete cascade`, `target`, `"window" check in ('15m','1h','24h','7d')`
- `start_price > 0`, `end_price > 0`, `pct_move`, `benchmark`, `benchmark_pct`
- `data_source check (= 'coins' or like 'onchain:%')`
- PK `(signal_id, target, "window")`
- `via text`: the macro tags a proxy move stands for (013)

**`coingecko_cache`** (created in **010_signal_moves**, extended by 012)
- `cache_key text pk`, `payload jsonb not null`, `fetched_at timestamptz not null default now()`
- Index `coingecko_cache_fetched_at (fetched_at)` (012).

**`pool_candles`** (011_treasury_splits): `network`, `pool`, `day date` (UTC; close = price at end of day), `open`, `high`, `low`, `close`, `volume_usd`, `fetched_at`. PK `(network, pool, day)`.

**`treasury_balances`** (011_treasury_splits): `treasury_id`, `coin_id`, `entity_id references entities` (nullable), `balance_date date`, `balance`, `net_change`, `source_url`, `fetched_at`. PK `(treasury_id, coin_id, balance_date)`.

**`treasury_splits`** (011_treasury_splits): `treasury_id`, `coin_id`, `pool`, `start_date`, `end_date`, `start_units`, `end_units`, nullable `start_price`, `end_price`, `start_price_day`, `end_price_day`, `units_effect_usd`, `price_effect_usd`, `total_usd`, then `end_source_url not null`. PK `(treasury_id, coin_id, start_date)`.

**Data-only migration.** 014 deletes `signal_moves` rows whose signal comes from an `rss` or `coingecko` source item stamped exactly 00:00:00 UTC (`014_drop_midnight_feed_moves.sql:3-7`).

#### Pool (`src/db/pool.ts`)

`makePool(url)` returns a default `pg.Pool` with no size or timeout options (`pool.ts:5-7`). `transaction(db, fn)` wraps `fn` in `begin`/`commit`, or `rollback` and rethrow (`pool.ts:9-22`).

---

### 3. Sources registry and ingest

#### 3.1 `registry/sources.json`

There are 46 entries. Fields: `id`, `kind`, `url`, `tier`, and the optional `about` and `extract`. **There is no per-source poll interval or schedule field.**

| kind | count | handled by |
|---|---|---|
| `rss` | 34 | `fetchFeed` in `pollOnce` |
| `coingecko` | 1 (`coingecko-news`, `…/news?per_page=20`, tier 3) | `fetchNews` in `pollOnce` |
| `telegram` | 1 (`watcherguru`, the public preview page `t.me/s/WatcherGuru`, tier 3) | `fetchChannel` in `pollOnce` |
| `treasury` | 1 (`coingecko-treasury`, `…/public_treasury`, tier 1) | `pollTreasury` (hourly) |
| `stream` | 9 (YouTube watch URLs or `/@channel/live` pages) | the GPU host, through `applySync`; then `windowStreams` |

- `extract`: 12 sources set `"gate"` (for example `goldman-sachs-yt`, `bloomberg-economics`, `wsj-markets`, `marketwatch`, `nikkei-asia`, `businesswire`, `prnewswire`, `sec-form4`, `fed-speeches`, `ecb-press`, `boj`, `boe`). The other 34 omit it, and seed writes `'always'` for them (`src/registry.ts:190`). Extract reads it as `policy` (`src/extract.ts:172`). Only `'gate'` sources go through the cheap gate model, and only when the gate lever is on (`src/extract.ts:250`).
- `about`: 12 sources name a publisher entity: `sec-press`→`o:sec`; `fed-press` and `fed-speeches`→`o:federal-reserve`; `ecb-press`→`o:ecb`; `boj`→`o:bank-of-japan`; `boe`→`o:bank-of-england`; the five `bls-*` sources→`o:bls`; `bea`→`o:bea`.
- `tier`: values 1 to 3. In code it is used **only** to order the stream sources that `applySync` sends to the GPU host (`order by tier, id`, `src/speech.ts:119`). Poll does not read it.
- CoinGecko URLs are stored as full Pro URLs. `cgUrl` rewrites them to the Demo host when needed (`src/coingecko-api.ts:7-11`).
- **live:** the database is missing `helius`, `solana-foundation-yt`, `jupiter-yt` and `lightspeed-yt`. They are in the JSON, but `seed` has not run since they were added.

#### 3.2 Seeding sources

`seed()` upserts each source with `on conflict (id) do update` for `kind`, `url`, `tier`, `about` and `extract` (`registry.ts:185-192`). Sources go in after entities, because `about` references them (`registry.ts:184`). The sources and entities share one transaction (`registry.ts:167-199`). Removing a source from the JSON **does not delete it** from the database.

#### 3.3 Scheduling and source selection (`src/poll.ts`)

- `pollForever(db, everyMs = 60_000)` logs `poll <iso>`, runs `pollOnce`, then sleeps 60 s. The sleep starts after the pass finishes, so a pass's runtime adds to the interval (`poll.ts:183-191`).
- `pollOnce` (`poll.ts:157-181`):
  1. Builds the matcher once: `buildMatcher(await loadAliases(db))` (`poll.ts:157`).
  2. Selects `sources where kind = any(Object.keys(FETCHERS))`, which means `rss` and `coingecko`, ordered by id (`poll.ts:128`, `158-160`). If none exist it logs `no sources: run \`fiber seed\` first`.
  3. Fetches **all of them concurrently** with `Promise.all` and no concurrency cap (`poll.ts:162-173`). Each source is fetched, passed to `ingest()`, and then `markPolled(db, id, null)` runs. On any throw the error is logged and `markPolled(db, id, err.message)` runs. There are no retries; the next pass, 60 s later, is the retry.
  4. When `sources.about` is set, the matcher is wrapped with `withPublisher(match, about, id)` (`poll.ts:165`, `src/triage.ts:39-44`), so every item from that feed mentions the publisher even when the text never names it.
  5. Runs `pollTreasury(db)` (`poll.ts:175`).
  6. Runs `windowStreams(db, match)` in its own try/catch (`poll.ts:176-180`). Poll does not talk to the speech service.
- `markPolled` writes `polled_at = now(), poll_error = $2`. Its own failure is logged and swallowed (`poll.ts:131-134`).
- **Treasury cadence.** `TREASURY_EVERY_MS = 3_600_000` and a module-level `treasuryAt = 0` (`poll.ts:136-137`). The first pass in a process always runs the treasury fetch. After that it runs at most hourly. Because the timestamp lives in process memory, each `poll --once` invocation runs the treasury fetch.

#### 3.4 Per-kind fetchers

**RSS/Atom: `fetchFeed(url)`** (`src/rss.ts:83-87`)
- `fetch` with `user-agent: fiber-news-research admin@example.org`. SEC and BLS reject browser user agents and want a declared bot with a contact address (`rss.ts:6-7`). Timeout: `AbortSignal.timeout(20_000)`.
- A non-2xx response throws `HTTP <status>`. The body goes to `parseFeed`.

**`parseFeed(xml)`** (`rss.ts:74-81`)
- It tries Atom first. `atomParser` keeps attributes with no prefix, and `entry` and `link` are always parsed as arrays (`rss.ts:39-44`). If `.feed` exists, `parseAtom` runs.
  - Link: the first `link` with no `rel` or with `rel === 'alternate'`, taking its `href` (`rss.ts:68`).
  - Body: `media:group/media:description` (YouTube), else `summary`, else `content` (`rss.ts:69`).
  - Date: `published ?? updated`.
  - `atomText` unwraps elements that carry attributes (`<title type="html">`) from `#text` (`rss.ts:62`).
- Otherwise it parses as RSS, ignoring attributes, with `item` always an array (`rss.ts:9`). Items come from `rss.channel.item` or, for RSS 1.0, `rdf:RDF.item` (`rss.ts:79`). Fields used: `link`, `title`, `description`, and `pubDate ?? dc:date` (`rss.ts:80`).
- `parseTagValue: false` in both parsers keeps all values as strings.

**`feedItem(link, title, body, date)`** (`rss.ts:46-59`) is the normaliser shared by RSS, Atom and CoinGecko news.
- `cleanText` the link and title. A link without a scheme gets `https://` prepended; BEA writes `www.bea.gov/...` (`rss.ts:49-50`).
- It drops the item (returns `[]`) when the URL or title is empty or `!URL.canParse(url)`. Only that one item is dropped, not the feed (test: `test/rss.test.ts:61-71`).
- `url = canonicalUrl(url)`, `title = cleaned title`, `body = cleanText(body)`.
- `published_at = new Date(String(date))`, or `null` when the date is missing or unparseable.

**`cleanText`** replaces tags `<[^>]*>` with spaces, decodes entities, collapses whitespace and trims (`rss.ts:21-25`). **`decodeEntities`** handles the named entities `amp lt gt quot apos nbsp` (case-insensitive), decimal `&#NN;` and hex `&#xNN;`. Unknown named entities stay as they are (`rss.ts:11-19`).

**CoinGecko news: `fetchNews(url)`** (`src/coingecko.ts:18-20`)
- `getJson(url)` → `fetch(cgUrl(url), {headers: cgHeaders(), timeout 20_000})`. A non-2xx response throws `HTTP <status>` (`coingecko.ts:8-12`).
- `parseNews(rows)` maps each `{title, url, posted_at, source_name}` to `feedItem(r.url, r.title, '', r.posted_at)`. The body is always empty and `source_name` is discarded (`coingecko.ts:14-16`). Rows without a title are dropped (`test/coingecko.test.ts:74-92`).

**Streams.** Stream sources are not in `FETCHERS`. Each sync answer lists the `kind='stream'` sources with `speech` on, `order by tier, id`, and the GPU host starts a session for whichever is live (Part 2, section 1.3). `fiber speech serve` stores the pushed segments in `stream_segments`. `windowStreams` turns segments into items:
- Windows are `WINDOW_S = 90` s by default (`FIBER_WINDOW_S`). A window closes only when the session clock (`max(t1)`) passes `t0 + span`, or when the session is `stopped`/`error`, which flushes the rest (`poll.ts:45-59`, `99-107`).
- Item id: `sha256("<session uuid>:<floor(t0)>")` (`poll.ts:82`).
- URL: `https://www.youtube.com/watch?v=<id>&t=<floor(t0)>`.
- Title: `<Source Name> HH:MM-HH:MM UTC`.
- Body: one `[mm:ss Sx] text` line per speaker turn (`poll.ts:68-75`).
- `published_at = started_at + t0` (`poll.ts:77-90`).
- Inserting the item and setting the segments' `windowed = true` happen in one transaction (`poll.ts:116-120`).

#### 3.5 Item identity and storage

- RSS and news: `itemId(url) = sha256(canonicalUrl(url))` hex (`rss.ts:35-37`).
- `canonicalUrl` trims, drops the `#hash`, deletes every query param whose name starts with `utm_` (case-insensitive), strips trailing slashes from the path, then strips one trailing `/` from the full string (`rss.ts:27-33`). `new URL` lowercases the scheme and host. Other query params and their order are kept, and `http` and `https` stay distinct (`test/rss.test.ts:22-29`).
- Identity is per URL across all sources, because `items.id` is the global PK. The same canonical URL from two feeds is stored once, under whichever source inserted it first.
- Stream windows: `sha256(session:t0)`. Treasury: `sha256("treasury:<treasury_id>:<coin_id>:<date>:<holding_net_change>")` (`src/coingecko.ts:56`).
- `ingest(db, sourceId, items, match)` runs **one transaction per item** (`poll.ts:29-38`). `insertItem` runs `match(title + "\n" + body)` and sets `triage = 'in'` when there is at least one mention, otherwise `'out'`. The insert is `on conflict (id) do nothing`. Only when a new row was inserted does it bulk-insert `item_mentions(item_id, entity_id, alias)` through `unnest` (`poll.ts:10-27`). Re-ingesting the same items changes nothing (`test/poll.test.ts:9-33`).
- An existing item is never updated by RSS or news ingest: a title edit or a corrected date is ignored. Triage is computed once, with the aliases as they were at first sight.

#### 3.6 Timestamps

- `published_at` is the feed's date as parsed by `new Date(...)`, or `null`. Nothing clamps future dates or checks time zones beyond what `Date` parsing does.
- `ingested_at` defaults to `now()` on insert.
- Readers use `coalesce(published_at, ingested_at)` as the item time (`cli.ts:31`, `82`, `133`, `166`).
- Stream items use wall time: `started_at + t0`.
- Treasury items use the API's balance date (`published_at = new Date(tx.date)`). The API gives no disclosure date (`coingecko.ts:40-42`).
- Downstream (README and migration 014), a feed item stamped exactly 00:00 UTC is treated as a date with no time and gets no move.

#### 3.7 Triage matcher (`src/triage.ts`)

The regex matcher that sets `items.triage` is described in Part 3, section 3.

---

### 4. Entity registry, seed and enrich

#### 4.1 Sources of entities (`seed()`, `src/registry.ts:153-204`)

`seed()` builds its entity list in this order: assets (top coins, then Solana ecosystem coins overriding them), then treasury holders, then hand-written entries (`registry.ts:165`). Each entity is then upserted (`on conflict (id) do update set type, name, meta`). Its aliases are **deleted and re-inserted**, so edits to the alias tables converge on the next seed (`registry.ts:170-183`).

1. **Hand-written: `registry/entities.json`.** 71 entries: 36 `person`, 35 `org`, no assets. Each entry has `id`, `type`, `name`, `meta`, and `aliases` as `{ word_ci?: [...], exact_cs?: [...] }`, flattened by `loadHandWritten()` (`registry.ts:142-151`).
   - Across all entries: 69 `word_ci` alias lists and 20 `exact_cs` lists.
   - `meta.wikidata` is on 67 entries, `x_handle` on 51, and `coingecko_treasury_id` on 6: `o:strategy`, `o:coinbase`, `o:circle`, `o:metaplanet`, `o:bitmine`, `o:trump-media`.
2. **Treasury holders.** `fetchTreasuryHolders()` pages `/entities/list?per_page=250&page=N` until a page returns fewer than 250 rows (`registry.ts:127-134`). Holders whose `id` matches a hand-written entry's `coingecko_treasury_id` are dropped (`registry.ts:155-156`). `holderEntity` (`registry.ts:100-114`) then builds each one:
   - id `o:<treasury id>`, type `org`, `meta {coingecko_treasury_id, ticker: symbol, country}`.
   - Name: `cleanName` removes zero-width characters and the first `( … )` note, then `LEGAL_SUFFIX` is stripped repeatedly (`inc|corp|corporation|ltd|limited|holding(s)|plc|ag|se|s.a|sa|a.s|as|asa|ab|pcl|l.p|co`) (`registry.ts:49-51`, `90-96`).
   - Aliases exist **only for holders with an exchange symbol**. Governments get none (`registry.ts:98`). Aliases are the name plus `HOLDER_EXTRA_ALIASES`, all `exact_cs`. Aliases of 2 characters or fewer and those in `SKIP_HOLDER_ALIASES` (block, bullish, treasury, moon, …) are dropped (`registry.ts:77-88`).
   - Tests: `test/registry.test.ts`.
3. **Top coins.** `/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1`, one page and uncached (`registry.ts:125`). Each coin becomes `assetEntity(coin)` (`registry.ts:53-73`):
   - id `cg:<id>`, type `asset`, name `cleanName(coin.name)`, `meta {symbol (upper), coingecko_id, market_cap_rank}`.
   - Name aliases: the name plus `EXTRA_ALIASES[id]`, where TON adds `Toncoin` and `TON`, Lido adds `Lido`, Polygon adds `Polygon` and `MATIC`, and EigenLayer adds `EigenLayer`. A name alias needs more than 2 characters. Its mode is `word_ci` unless the `AMBIGUOUS` table says `exact_cs` or `skip`.
   - Symbol aliases: the bare `SYMBOL` as `exact_cs` when it is longer than 2 characters and not `skip`; `$SYMBOL` as `exact_cs` when the symbol is longer than 1 character.
   - An alias already set to `exact_cs` is never downgraded (`registry.ts:57-59`).
   - `AMBIGUOUS` (`registry.ts:20-40`) lists about 40 `skip` words (one, sun, ai, trump, nvidia, spacex, …) and about 45 `exact_cs` words (Sky, Render, Jupiter, TON, …).
4. **Solana ecosystem plus pool pinning.** `fetchSolanaAssets(db, nativeSol)` (`src/solana-registry.ts:66-100`):
   - `ecosystemCoins`: `/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=250&page=1` through `cachedMarketData` with a 1 h TTL. The loop is hard-capped at page 1 ("top 250 by market cap only", `solana-registry.ts:35-36`).
   - Mint lookup: `/coins/list?include_platform=true` through `cachedMarketData` with a 24 h TTL. This yields a `coin id → platforms.solana` map (`solana-registry.ts:69`, `77-81`).
   - Existing pins: `select … from entities where type='asset' and meta ? 'solana_pool'`. Already-pinned mints are not looked up again, so pins survive a re-seed (`solana-registry.ts:70-73`, `82-87`).
   - Native SOL (from the top-coins list) is appended if the category lacks it. SOL uses `SOL_MINT = So111…112` as its address (`solana-registry.ts:5`, `75`, `83`, `86`).
   - `findPool(mint)` calls `/onchain/networks/solana/tokens/<mint>/pools` with a 24 h TTL. For SOL it looks up both `SOL_MINT` and `USDC_MINT`. A 404 is ignored (`solana-registry.ts:50-64`).
   - `selectSolanaPool` keeps pools where the other side is USDC (`EPjF…Dt1v`) or SOL and `reserve_in_usd` is finite and positive, picks the highest liquidity, and breaks ties by the lowest address (`solana-registry.ts:12-31`).
   - Two workers drain the mints that still need a pin. A failed lookup is logged and leaves the mint unpinned (`solana-registry.ts:88-94`).
   - Back in `seed`, every Solana coin's entity replaces the top-coin version in the map and gets `meta.platforms = {solana: mint}` and `meta.solana_pool = pool` when known (`registry.ts:159-164`).
5. Seed returns the database totals: `select count(*)` of `entities` and `entity_aliases` (`registry.ts:200-203`).

**live:** 255 assets, 276 orgs, 36 people, 1024 aliases, 247 entities with `coingecko_treasury_id`, and **0 entities with `solana_pool`**. That last count means pool pinning has not run against this database, or did not persist.

`loadAliases(db)` returns every row of `entity_aliases` (`registry.ts:206-208`). Poll rebuilds the matcher once per pass.

#### 4.2 Enrich (`src/enrich.ts`)

`enrich(db, {all, force, ids, run})` (`enrich.ts:206-241`) works as follows.

**Targets** (`enrich.ts:207-216`):
- Entities filtered by `ids` when given.
- Skipped if a profile already exists, unless `force`.
- By default, only entities with a signal (as `speaker_entity_id` or in `signal_entities`). `all` or explicit ids lift that limit.

**Processing.** Two concurrent workers.

**Source by type** (`enrich.ts:203`):
- `asset` → `fromCoinGecko`: `GET https://pro-api.coingecko.com/api/v3/coins/<coingecko_id>?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false` with the header `x-cg-pro-api-key` (`enrich.ts:107-114`). `coinProfile` (`enrich.ts:77-87`) maps it:
  - headline `SYMBOL · <first category that is not generic>`, where generic matches `/ecosystem|portfolio|holdings|launchpad|made in|smart contract platform/i`
  - summary = first 3 sentences of `description.en`; intro = up to 2000 cleaned characters
  - `image.large`, `https://www.coingecko.com/en/coins/<id>`, and the first non-empty homepage
- `person` and `org` → `fromWikidata` (`enrich.ts:89-105`):
  - The QID is `meta.wikidata`, pinned by hand in `registry/entities.json`. Nothing is searched by name, for a person or an organisation: a search finds namesakes, and their description and portrait would stand in for what the sources said. An organisation without `meta.wikidata` gets `NONE`; a person without it gets the broadcast profile (`streamProfile`) or `NONE`. Migration 050 deleted every `wikipedia` profile of an entity with no pinned item (those came from the old name search), with the avatar agent's pick for it.
  - `wbgetentities` with props `claims|descriptions|sitelinks`, sitefilter `enwiki`.
  - If an enwiki title exists, the Wikipedia `prop=extracts&exintro=1&explaintext=1&redirects=1` intro is fetched.
- `wikidataProfile` (`enrich.ts:57-73`):
  - Image: a person uses P18 (image), falling back to P154 (logo); an org uses P154, falling back to P18. The URL is `commons.wikimedia.org/wiki/Special:FilePath/<file>?width=256`.
  - **Favicon fallback**, non-person only, when P856 (website) parses as a URL: `https://www.google.com/s2/favicons?domain=<host>&sz=128` (`enrich.ts:62-63`).
  - Headline: the capitalised Wikidata description. Summary: the first 3 sentences (`firstSentences` splits on `[.!?]` followed by an upper-case letter or quote). URL: the enwiki page, else `wikidata.org/wiki/<QID>`.

**HTTP** (`enrich.ts:27-35`): `getJson` sends `user-agent: fiber-research/0.1 (entity profiles)` with a 20 s timeout. A 429 is retried up to 4 tries in total, sleeping `Retry-After` seconds, or 30 s when the header is missing. Other non-2xx responses throw `HTTP <status> <host>`.

**Roles and what-it-does tags** (`askLabels`, `enrich.ts:186-201`). These run only when the profile source is not `none`.
- Person: `prompts/roles/v2.md` (`ROLES_VERSION='roles-v2'`). The schema allows up to 3 `{title ≤40, org ≤60|null}`. The input text is the full intro, or the summary when there is no intro.
- Everything else, including assets: `prompts/activities/v2.md` (`ACTIVITIES_VERSION='activities-v2'`). The schema allows up to 3 tags of 30 characters or fewer. The input is `headline. intro`.
- Model `'haiku'`, `thinking: false`, through `runClaude` (injectable as `opts.run`). Every call is logged to `llm_calls` with step `roles`/`activities` and `item_id` null (`enrich.ts:196-199`).
- `verifiedRoles` (`enrich.ts:137-148`) keeps a role only if its `org` is null or appears (case-insensitive) in the text. It also keeps only the first role per org, and at most 3.
- `activityTags` (`enrich.ts:162-172`) drops blank tags, generic ones (`/^(publicly traded|(\S+ )?(company|firm|agency|platform|organi[sz]ation))$/i`), the entity's own name, and case-insensitive duplicates, and keeps at most 3. Tags are stored as `{title, org: null}` so they render as role chips.

**Storage.** `entity_profiles` is upserted with `roles = JSON.stringify(roles)` and `fetched_at = now()` (`enrich.ts:226-232`). A miss is stored as `source='none'`, so it is not retried without `--force`. An exception lands in `failed` and stores nothing, so it is retried on the next run.

---

### 5. CoinGecko API client

#### 5.1 Host and plan (`src/coingecko-api.ts`)

- `PRO = https://pro-api.coingecko.com/api/v3` and `DEMO = https://api.coingecko.com/api/v3`. The plan is chosen per call from `process.env.COINGECKO_API_PLAN === 'demo'` (`coingecko-api.ts:3-5`).
- `cgUrl(pathOrUrl)` strips a leading Pro prefix when present, then prepends the active host (`coingecko-api.ts:8-11`). Sources store full Pro URLs, and the Demo plan rewrites them (`test/coingecko-api.test.ts`).
- `cgHeaders()` returns `{x-cg-demo-api-key | x-cg-pro-api-key: COINGECKO_API_KEY}` and throws when the key is unset (`coingecko-api.ts:13-17`).

#### 5.2 Three CoinGecko fetch paths

| Function | Used by | Cache | Retry | Timeout | Error |
|---|---|---|---|---|---|
| `cachedMarketData(db, path, ttl, cacheKey=path)` (`src/market-data.ts:14-40`) | Solana registry (markets, coins/list, pools), move prices, category snapshots | yes (`coingecko_cache`) | yes | 30 s | `CoinGeckoError(status, path)` |
| `coingecko<T>(path)` (`src/registry.ts:116-123`) | seed: top coins, `/entities/list` | no | no | 30 s | `Error("coingecko <status>")` |
| `getJson(url)` (`src/coingecko.ts:8-12`) | news, treasury poll, treasury backfill (history and OHLCV) | no | no | 20 s | `Error("HTTP <status>")` |

A fourth, separate path is `enrich.fromCoinGecko`, which calls the hard-coded Pro URL and header (§4.2).

#### 5.3 `coingecko_cache` semantics (`cachedMarketData`)

- **Key.** `cache_key` defaults to the path as passed: the path and query string with no host. Callers include time bounds in the query, for example `&from=…&to=…`, so each distinct window is its own row (`src/move-prices.ts:40`, `49`, `62`).
- **Freshness.** A row is a hit when `fetched_at >= now - ttl` (`market-data.ts:15-19`), and a hit returns `payload` without any network call. TTLs in this scope are 1 h for the Solana ecosystem markets and 24 h for `/coins/list` and the pool lookups (`solana-registry.ts:38`, `58`, `69`). Other callers: 1 min for the recent day of `market_chart`, `SNAPSHOT/3 = 5 min` for `/coins/categories`, and `CACHE_HISTORY = 3650 days` exists for settled history (`src/move-prices.ts:7-9`, `40`, `75`).
- **Write.** `insert … on conflict (cache_key) do update set payload = excluded.payload, fetched_at = excluded.fetched_at`. The excluded `fetched_at` is the column default `now()` (`market-data.ts:28-32`).
- **Category snapshots.** These use the same table with synthetic keys `/coins/categories:<floor(now, 15 min)>`, inserted `on conflict do nothing`, and later read back by `fetched_at` range (`src/move-prices.ts:71-95`).
- **Pruning.** `computeMoves` deletes rows with `fetched_at < now - RETENTION_DAYS (8) days` (`src/moves.ts:69`, `src/move-math.ts:55`). Index 012 exists for that prune and for the snapshot reads.
- The key ignores the plan (Pro or Demo) and the API key.

#### 5.4 Rate limiting and retries

- No client-side rate limiter or token bucket exists anywhere. Throughput is bounded only by worker counts: 2 workers for pool pinning, 8 for treasury companies, 2 for enrich, and unbounded `Promise.all` for poll sources.
- `cachedMarketData` retries up to attempt 3, so at most 4 requests in total, and only on 429 or 5xx. Any other status, or the last failure, throws `CoinGeckoError` (`market-data.ts:35`). Before each retry it cancels the response body. It then sleeps `Retry-After` seconds when the header is positive, otherwise 60 s on 429, otherwise `1000 * 2^attempt` ms (1 s, 2 s, 4 s) (`market-data.ts:36-38`). A timeout or network error throws straight out of `fetch` with no retry.
- `findPool` treats `CoinGeckoError` 404 as "no pools" (`solana-registry.ts:59-61`).
- The other two paths fail on the first non-2xx. Poll records the failure on `sources.poll_error`, and the next pass is the retry.

---

### 6. Treasury

#### 6.1 Treasury transactions → signals (poll path, `src/coingecko.ts:76-143`)

- **Trigger.** `pollTreasury` takes every `kind='treasury'` source, which is just `coingecko-treasury` with base URL `…/api/v3/public_treasury`, and calls `ingestTreasury(db, id, url)` at most hourly (`poll.ts:139-154`). If some companies failed, `poll_error` becomes `"<n> companies failed"`.
- **Companies.** Every entity with `meta ? 'coingecko_treasury_id'`, which means auto holders (governments included) plus the 6 hand-written ones (`coingecko.ts:77-80`). Coins: a `coingecko_id → {entity_id, symbol}` map of all assets (`coingecko.ts:81-83`).
- **Fetch.** Eight workers pull from a shared queue. Each calls `getJson(\`${base}/${treasury_id}/transaction_history\`)` with no `coin_ids` filter, and keeps only transactions with `date >= now - sinceMs`, where the default `sinceMs` is 30 days. The window avoids flooding the feed with history on the first poll (`coingecko.ts:75-76`, `87-106`). A company that throws is added to `failed`.
- **Text generation.** `treasurySignal(company, coin|null, tx)` (`coingecko.ts:44-73`):
  - Symbol: the registry symbol, else `coin_id.toUpperCase()`.
  - Verb: `rose` when `holding_net_change >= 0`, else `fell`. The wording never says bought or sold, because a rise can be purchases, staking or a reclassification (`coingecko.ts:40-43`). Test: `test/coingecko.test.ts:32-50`.
  - Title: `"<Company> reported <SYM> holdings rose|fell by <n>"`.
  - Body: `"Reported balance <bal> <SYM> as of <YYYY-MM-DD>; change ±<n> <SYM>[; reported value $X.YM|B][; reported average price $p]."` Value appears only when `transaction_value_usd` is truthy, and price only when `average_entry_value_usd > 0`. `usd()` prints `$X.XB` at ≥1e9 and `$X.XM` otherwise.
  - Statement: `"<Company> reported holdings rose|fell by <n> <SYM> to <bal> <SYM> as of <date>[ (reported value …)]."`. The quote is `''`, because generated text is data, not speech.
  - `polarity` is `bullish` for a rise and `bearish` for a fall. `major` is set when `transaction_value_usd >= MAJOR_USD = 100_000_000` (`coingecko.ts:36`, `67`).
  - Entities: the company as `subject`, plus the coin as `mentioned` when it is in the registry.
- **Write** (one transaction per transaction row, `coingecko.ts:111-138`):
  - `insert into items (…, triage) values (…, 'in') on conflict (id) do update set title, body returning (xmax = 0) as inserted`.
  - If the row already existed, it refreshes `signals.statement` and `quote` for that item so older rows follow the current template, and inserts nothing else.
  - If the row is new, it inserts `item_mentions` with alias `'coingecko'`, one `signals` row (`kind 'announcement'`, `specific = novel = true`, `quote_verified = true`, `status 'ok'`, `speaker_entity_id = company`, `call_id` null), and `signal_entities`.
- **Extraction skips these items.** `pendingItems` filters `src.kind <> 'treasury'` (`src/extract.ts:178`).

#### 6.2 SOL balance backfill (`backfillTreasury`, `src/treasury.ts:100-141`)

`fiber treasury backfill [IDS…]` runs it. The defaults are `ids = DEMO_ISSUERS` (`forward-industries`, `defi-dev`, `galaxy-digital-holdings-ltd`, `sharps-technology`, `remixpoint`), `coinId = 'solana'` and `pool = SOL_USDC_POOL = Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE`. That pool is the Orca SOL/USDC whirlpool, pinned by hand (`treasury.ts:5-9`).

1. **Candles.** `fetchCandles(pool)` pages up to 10 times through `/onchain/networks/solana/pools/<pool>/ohlcv/day?limit=1000&currency=usd&token=<SOL_MINT>[&before_timestamp=<min ts>]`. It stops when a page brings no new timestamps (`treasury.ts:86-98`).
   - `parseCandles` turns rows `[unix s, o, h, l, c, vol]` (newest first) into `{day: ISO date, …}`. It drops the day still in progress, keeping a candle only when `t*1000 + 86_400_000 <= now`, and sorts oldest first (`treasury.ts:28-33`).
   - The candles are upserted into `pool_candles (network='solana', pool, day)`, refreshing the OHLCV values and `fetched_at`, all in one transaction (`treasury.ts:102-111`).
2. **Balances, per issuer.** `getJson(/public_treasury/<id>/transaction_history?coin_ids=solana)`, then `parseBalances(txs, 'solana')` (`treasury.ts:47-60`):
   - Keeps only that coin's rows.
   - Keeps one balance per UTC day: the **first listed** row, since the API lists newest first.
   - Sorts oldest first. `net_change` is recomputed as the step between consecutive kept balances; the first keeps the API's value.
3. **Splits.** `splits(balances, candles)` produces one row per consecutive pair (`treasury.ts:62-83`).
   - The price for a date comes from `closeAt(candles, day)`: the last completed close **at or before** that day. It is `null` when there is none or when it is more than `MAX_STALE_DAYS = 3` days old (`treasury.ts:11`, `36-44`).
   - When either price is missing, all three USD fields are null.
4. **Write.** One transaction per issuer. The entity id is looked up by `meta->>'coingecko_treasury_id'` and may be null. Then **delete and re-insert** both `treasury_balances` and `treasury_splits` for `(treasury_id, coin_id)` (`treasury.ts:117-137`).
5. **Result.** The CLI prints the candle count with the first and last day, and per issuer the counts of balances, splits and priced splits (`cli.ts:371-372`).

#### 6.3 Value split math (`valueSplit`, `treasury.ts:20-24`)

For start `(units₀, price₀)` and end `(units₁, price₁)`:

```
unitsEffectUsd = (units₁ − units₀) × price₁      // SOL added or removed, valued at the end price
priceEffectUsd = units₀ × (price₁ − price₀)      // price move on the starting holdings
totalUsd       = unitsEffectUsd + priceEffectUsd = units₁·price₁ − units₀·price₀
```

The two parts add up exactly to the change in value. Test case: 100 SOL @ $200 → 150 SOL @ $150 gives units +$7,500, price −$5,000, total +$2,500 (`test/treasury.test.ts:8-24`).

---

### 7. Cross-source dedup (`src/dedup.ts`, used in `src/extract.ts:239-248`)

Dedup runs at **extract** time, not at ingest. It applies when the `dedup` lever is on (`FIBER_DEDUP`, default on) and the item's source kind is `rss` (`extract.ts:240`).

1. **Candidates** (`earlierStories`, `dedup.ts:44-58`) are items `i` that meet all of these conditions:
   - a different item id
   - `story_of is null`, so not itself a repeat
   - from a source of kind `rss`
   - `ingested_at` within the **48 h** before the new item's `ingested_at` (`STORY_WINDOW_HOURS = 48`)
   - at least one `llm_calls` row with `step='extract'` for `i`, of any prompt version, errored or not
   - sharing at least one mentioned entity with the new item
   
   Each candidate carries its full mentioned-entity array.
2. **Tokens** (`titleTokens`, `dedup.ts:10-13`):
   - `normalize(title)` from `extract.ts`: entity decode, NFKC, curly quotes to straight, dashes to `-`, whitespace collapsed.
   - Lowercase, drop `'s`, split on runs of characters other than letters, digits, `$`, `.` and `%`.
   - Strip leading and trailing dots, then keep tokens longer than 1 character that are not in the 29-word `STOP` set.
3. **Score** (`closestStory`, `dedup.ts:26-36`): skip candidates from the **same source** (monthly releases share most title words) and candidates sharing no entity. Score each remaining candidate with Jaccard similarity: `|A∩B| / |A∪B|`, which is 0 if either set is empty (`dedup.ts:15-20`). The single best candidate wins.
4. **Decide** (`sameStory`, `dedup.ts:38-41`): when the best score is at least `STORY_THRESHOLD = 0.6`, the item is a repeat. Extract sets `items.story_of = <earlier id>`, counts it in `sum.repeats`, and skips extraction (`extract.ts:243-247`). Items with `story_of` set are excluded from later `pendingItems` scans (`extract.ts:178`).
5. **Separate URL-level dedup.** The `items.id` PK collapses the same canonical URL at ingest time (§3.5).
6. `fiber eval dedup [--t T]` reports on the threshold using `closestStory` (`src/eval.ts:4`, `457`, `704`).

---

### 8. launchd jobs (`ops/*.plist`)

| Plist | Label | Runs | Cadence | Logs |
|---|---|---|---|---|
| `ops/ag.fiber.poll.plist` | `ag.fiber.poll` | `/opt/homebrew/bin/pnpm fiber poll` in `/Users/theo/Documents/PROJECT/fiber` | Runs `pollForever`, which loops every 60 s and handles the treasury hourly. `RunAtLoad` and `KeepAlive` are true and `ThrottleInterval` is 30 s, so launchd restarts the job when it exits, at most once per 30 s. | stdout and stderr → `logs/poll.log` |
| `ops/ag.fiber.extract.plist` | `ag.fiber.extract` | `/opt/homebrew/bin/pnpm fiber extract` | Runs `extractForever`, which sleeps 30 s between passes (`src/extract.ts:311-318`). Same `RunAtLoad`/`KeepAlive`/`Throttle 30`. | stdout and stderr → `logs/extract.log` |

Both plists set `PATH=/Users/theo/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, so that `pnpm`, `node` and the `claude` CLI are on the path. They load no environment beyond `PATH`. Credentials come from `.env` through `node --env-file=.env` in the `fiber` script. Paths are absolute and specific to one user. `logs/` also holds `poll.pid` and `extract.pid`, which neither plist nor code in scope writes. **There is no plist for `moves --watch`**, even though the README says live sector moves need it.

---

### Known gaps
1. **Migration number collisions and out-of-order application.** Five numbers are used twice (005, 006, 009, 010, 011). The runner tracks filenames and applies any missing file regardless of number, so the live `applied_at` order differs from filename order. For example, `011_treasury_splits` was applied before `009_signal_attribution`. The runner takes no lock (`src/db/migrate.ts:9`).
2. **`coingecko_cache` is created in `010_signal_moves.sql`**, a migration named for something else. Only migration 013 uses `if not exists`.
3. **Sources have no poll interval or policy field.** All `rss` and `coingecko` sources are fetched every 60 s at once with an uncapped `Promise.all` (`poll.ts:162`). `tier` is read only to order stream sources (`speech.ts:119`). CoinGecko `/news` is called every minute.
4. **Treasury runs on every `poll --once` invocation,** because the hourly gate `treasuryAt` is module memory (`poll.ts:136-141`).
5. **Enrich ignores the Demo plan.** `fromCoinGecko` hard-codes the Pro URL and `x-cg-pro-api-key` (`enrich.ts:107-113`), so with `COINGECKO_API_PLAN=demo` asset profiles fail.
6. **Three separate CoinGecko fetchers with different behaviour,** plus enrich's own. Only `cachedMarketData` caches and retries. Seed's top coins and `/entities/list`, news, treasury history and the OHLCV backfill are uncached and fail on the first 429. Treasury polling hits 8 companies at once with no backoff.
7. **The cache key omits the plan,** so a Pro and a Demo response for the same path share a row.
8. **Dead loop.** `ecosystemCoins` uses `for (let page = 1; page <= 1; page++)` (`solana-registry.ts:36`); the `if (rows.length < PAGE_SIZE) break` never matters.
9. **Seed never deletes.** Sources and entities removed from the JSON or from CoinGecko's lists stay in the database. Aliases are replaced per entity, and only for entities still produced.
10. **Seed can drop a Solana pin.** Seed overwrites `meta`. A coin that was pinned earlier but has left the Solana top 250 is re-written from the top-coins list without `solana_pool` or `platforms` (`registry.ts:158-164`, `172-173`).
11. **live:** 0 entities have `solana_pool`, even though seed pins pools. The four newest RSS sources (`helius`, `*-yt` for Solana Foundation, Jupiter, Lightspeed) are missing from `sources`. The database was not re-seeded after those changes.
12. **Two separate SOL pool choices.** The treasury page uses a hand-pinned `SOL_USDC_POOL` (`treasury.ts:5-7`, "Phase 1 pool pinning can replace it"), while registry pinning picks SOL's pool independently (`solana-registry.ts:53`).
13. **Inconsistent treasury fetches.** The poll path fetches `/public_treasury/{id}/transaction_history` without `coin_ids`, filters by balance date (30 days), and therefore misses a late disclosure of an older balance. The backfill passes `coin_ids=solana` and covers only 5 demo issuers by default.
14. **Treasury signal edge cases.** A treasury item that already exists keeps its original `published_at` and mentions. Only title, body, statement and quote are refreshed. `holding_net_change = 0` is worded as "rose" (`coingecko.ts:46`).
15. **RSS items are first-write-wins.** Title and date corrections are never applied, and triage is computed once against the aliases as they were at ingest.
16. **Canonical URLs keep tracking parameters other than `utm_*`** (for example `fbclid` or `ref`) and keep query order, so those variants get distinct ids. `http` and `https` also stay distinct.
17. **CoinGecko news drops data.** Items have an empty body and `source_name` is thrown away (`coingecko.ts:15`), so triage matches on titles only.
18. **`decodeEntities` can throw on a bad character reference.** It calls `String.fromCodePoint` on any numeric reference, and an out-of-range one (for example `&#x110000;`) throws `RangeError`. The error comes out of `parseFeed` and fails the whole feed for that pass (`rss.ts:16-17`).
19. **Inconsistent dedup candidates.** `earlierStories` counts a candidate as "sent to extraction" if any `extract` `llm_calls` row exists, even an errored one or one from another prompt family (`dedup.ts:53`). The 48 h window is measured on `ingested_at`, not `published_at`.
20. **A failed enrich label call is cached as no roles.** The profile is still stored with `roles = []`, so it is not retried without `--force` (`enrich.ts:225-232`). `prompts/roles/v1.md` and `prompts/activities/v1.md` are unused.
21. **CLI and usage-text gaps.** `extract` drops `--source` in forever mode (`cli.ts:331`). The CLI usage string lists eval variants `set | v2 | report`, but the code accepts many more (`eval.ts:716`).
22. **`.env.example` is incomplete.** It omits `SPEECH_TOKEN` (required by `fiber speech serve`) and the `FIBER_*` lever variables.
23. **Ops gaps.** No launchd job exists for `moves --watch`, though the README needs it for sector moves. The plist paths are hard-coded to one user's home directory. `logs/*.pid` files exist with no writer in scope.
24. **`treasury_splits` keys omit the pool.** The PK leaves out `pool` (`011_treasury_splits.sql:46`), so running the backfill with a different pool overwrites the previous pool's splits rather than adding to them. The rows are deleted and re-inserted anyway.

## Part 2. Live broadcasts: transcription and stream ingest

Fiber turns YouTube live broadcasts (Bloomberg, Yahoo Finance, CNBC, the Fed, CoinDesk, Blockworks, Bankless: `registry/sources.json:16-24`) into the same `items` rows that RSS feeds produce, so extraction, classification and price moves treat a 90-second slice of a broadcast like a short article. Two processes do this:

- **fiber-speech** (`speech/`), a Python service on a GPU host behind campus NAT. It captures the audio, transcribes it, labels speakers, and stores numbered segments in SQLite. It has no inbound port. Every 5 s it posts what Fiber has not yet stored to `$FIBER_URL/speech/sync`.
- **fiber** (`src/`), the Node CLI on the Fiber host. `fiber speech serve` receives each push, stores it in Postgres, and answers with the highest stored `seq` per session, the stream sources to transcribe, and the sessions to stop. `fiber poll` cuts the stored segments into window items.

![Live broadcast path: the GPU host captures and transcribes into SQLite and pushes segments past the acked seq to Fiber, which stores them and cuts 90 s windows in Postgres; the web app serves them to the browser.](diagrams/live-path.svg)

[Open the diagram as a page](diagrams/live-path.html).

The service README states that the code "has run on macOS with `--device cpu` only. The GPU path, the Docker image, the systemd unit and the WSL2 setup have not run on a GPU host yet" (`speech/README.md:17`). Everything below about CUDA is what the code and configuration do, not observed behaviour.

---

### 1. The speech service

#### 1.1 Package and process

- Python `>=3.11,<3.13` (`speech/pyproject.toml:5`), pinned to 3.12 (`speech/.python-version`). Dependencies: yt-dlp, numpy, faster-whisper `>=1.1`, pyannote.audio `>=3.3,<4`, plus three compatibility caps: `huggingface-hub<1` (pyannote 3 passes `use_auth_token`), `torch<2.9` and `torchaudio<2.9` (pyannote 3 reads `torchaudio.AudioMetaData`) (`speech/pyproject.toml:6-16`). There is no web framework: the push uses `urllib.request` from the standard library. `requirements.txt` resolves these to `faster-whisper==1.2.1`, `pyannote-audio==3.4.0`, `torch==2.8.0`, `ctranslate2==4.9.1`, `yt-dlp==2026.11.23`.
- Entry point `fiber-speech = fiber_speech.main:main` (`speech/pyproject.toml:18-19`).
- `main()` (`speech/src/fiber_speech/main.py:38-59`): exits unless both `FIBER_URL` and `SPEECH_TOKEN` are set (`:40-42`). It builds the `Engine` (loads models) and a `Manager` over a `Store`, then calls `manager.resume()` to restart every session left `starting`/`live`. It prints `fiber-speech pushing to <FIBER_URL> every <n> s: …` (`:50-51`), which the setup and update scripts wait for. Then it runs `Pusher.run` until SIGTERM or Ctrl-C, and `manager.shutdown()` runs in a `finally` (`:52-59`).

Modules:

| File | Role |
|---|---|
| `main.py` | CLI flags, hardware profiles, startup |
| `push.py` | `Pusher`: the sync loop to Fiber, starting and stopping sessions |
| `sessions.py` | `Manager`: one thread per session, admission control, RTF |
| `feed.py` | yt-dlp resolution, ffmpeg capture, `Feed` chunker with the session clock |
| `asr.py` | faster-whisper call, noise cleaning, word placement on the stream clock |
| `speakers.py` | word-to-turn assignment, segment splitting, cross-window speaker `Registry` |
| `engine.py` | loaded models, GPU lock, per-session `Transcriber`, pyannote wrapper |
| `store.py` | SQLite schema and queries |

#### 1.2 Push protocol (`push.py`)

The service opens no port. `poster(fiber_url, token)` sends `POST <FIBER_URL>/speech/sync` with `Authorization: Bearer <token>`, a JSON body and a 30 s timeout, using `urllib.request` (`push.py:18-27`). `Pusher.run` calls `tick()` every `--sync-s` seconds (default 5), counted from the start of the previous tick. A failed tick prints `sync failed: <error>` for an `OSError`, or a traceback for anything else, and the loop continues (`push.py:107-116`). The TypeScript types for both bodies are `SyncRequest` and `SyncResponse` in `src/speech.ts:11-21`.

| Part | Contents | Code |
|---|---|---|
| Request `host` | `{profile, device, asr, diarization, active_sessions, capacity, rtf}`. `asr` and `diarization` are model names from `Engine.info()`; `rtf` is rounded to 3 places or null; `capacity` is null until measured | `push.py:43-47`, `engine.py:95-102` |
| Request `sessions` | One entry per session from `store.undelivered()`: `{id, source_id, video_id, kind, status, error, started_at (ISO 8601 UTC or null), model, diarization, segments, voices}`. `kind` is `live` (a stream) or `video` (an upload Fiber offered); Fiber reads a missing `kind` as `live`, for a box older than video jobs. A `video` session sends `started_at` only once it is `live`: it is then the upload time yt-dlp reports, or Fiber's `published_at` when yt-dlp has none. `segments` are at most `BATCH = 500` `{seq, t0, t1, text, speaker}` after the session's `acked_seq`. `voices` are every `{speaker, n, embedding}`, in label order | `push.py:49-61`, `store.py:121-125`, `:147-153`, `:169-172` |
| Request `refused` | `{source_id, reason, message}` for each wanted source that could not start. `reason` is `not_live`, `full` or `error` | `push.py:80-105` |
| Response `acked` | `{<session id>: <highest stored seq>}` | `src/speech.ts:121-128` |
| Response `streams` | `[{source_id, url}]`, every `kind='stream'` source with `speech` on, `order by tier, id` | `applySync` |
| Response `videos` | Always `[]`. Recorded videos are links the stream box runs (Part 2, section 3.7); the field stays so an older service still reads a list | `applySync` |
| Response `stop` | Session ids that an operator asked to stop (`fiber stream stop`), plus every `live`-kind session of a stream source switched off, that Fiber still holds as `starting`/`live` | `applySync` |

`t0`/`t1` are seconds since the session's first decoded audio sample (`feed.py:31-33`), not seconds into the YouTube video.

**Acks.** `tick()` raises each session's `acked_seq` to the acked value, and never lowers it (`push.py:63-74`). SQLite is the outbox. A lost request or a lost answer leaves `acked_seq` where it was, so the next tick resends the same segments, and Fiber ignores the duplicates. A session is marked `delivered` once a final status is acked together with its last segment. After that, `undelivered()` leaves it out of every request.

**Final status waits for the last segment.** `session()` reads the session row before the segments. It reports `stopped` or `error` only when the batch ends at the session's last `seq`. Until then it reports `live` (`push.py:49-57`). Fiber flushes a session's last window as soon as it reads the session stopped, so a stop that arrived before its last segments would cut the transcript short. Tests: `test_a_final_status_is_withheld_until_the_request_that_carries_the_last_segment` and `test_a_final_status_is_resent_when_fiber_did_not_ack_it` (`speech/tests/test_push.py:114-137`).

**Starting sessions** (`reconcile`, `push.py:80-105`). After the acks, `tick()` stops every session named in `stop` that exists locally (`:75-77`), then walks `streams` in Fiber's order:
- A source that already has a `starting` or `live` session (`store.active_sources()`) is skipped and its refusal cleared.
- A source probed less than `PROBE_EVERY_S = 60` s ago is skipped (`push.py:13`, `:91-93`).
- Otherwise it calls `manager.start(url, source_id)`. A `ValueError` that contains `" is not live"` is refused as `not_live`. Any other `ValueError` or exception is refused as `error`. `Full` is refused as `full`, and the walk stops there, so a lower tier never takes the slot a higher tier was refused (`:98-105`).
- Refusals for sources that are no longer in `streams` are dropped (`:82-83`).

Tests: `test_sources_start_in_fiber_order_and_a_full_gpu_stops_the_lower_tiers`, `test_an_idle_source_is_probed_at_most_once_a_minute_and_a_running_one_never` and `test_fiber_stop_list_stops_the_session_and_its_stop_is_reported_with_its_last_segment` (`test_push.py:139-202`).

#### 1.3 Session lifecycle (`sessions.py`)

`Manager` (`sessions.py:20-110`) holds `workers: {sid: (Thread, Event)}`, a `user_stopped` set, a lock, and `rtfs`, a `deque(maxlen=20)` of per-chunk RTF samples (`:31-36`).

**Start** (`sessions.py:45-55`):
1. `probe(url)` is `feed.live_video_id` (wired in `main.py:48`). It runs yt-dlp `extract_info(download=False)` and raises `ValueError` unless `live_status == "is_live"`; a `GeoRestrictedError` becomes "is blocked in this region" (`feed.py:105-115`). `Pusher.reconcile` calls `start` only for a source with no running session, at most once a minute (section 1.2).
2. The URL is canonicalised to `https://www.youtube.com/watch?v=<id>` (`:47`). A channel's `/live` page and the watch URL therefore map to the same session.
3. Under the lock: if `store.active(url)` has a `starting`/`live` session for that watch URL, its id is returned (`:49-50`). Otherwise admission control runs (section 1.6), then `store.create` inserts a `starting` row with the `source_id` and `spawn` starts a daemon thread named `session-<8 chars>` (`:53-54`, `:78-82`).

**Run** (`sessions.py:84-110`): builds a `Feed` over `connect(s.url)` with the stored `started_at` and `t=s.last_t1` (so a resumed session continues its clock), opens a `Transcriber` with the session's stored voices (`:87`), and for each chunk:
- on the first chunk, stores `started_at` from the feed and sets `status='live'` (`:90-92`);
- runs `transcriber.process(chunk)`, measuring wall time (`took`) and RTF as GPU seconds charged to this transcriber divided by chunk seconds (`:93-97`);
- appends the segments with a fresh gapless `seq` and saves the voice centroids (`:98-99`);
- prints `t=…s N segments seq … process …s RTF … lag …s reconnects …`, where `lag = now - started_at - (chunk.t0 + chunk.seconds)` (`:100-102`).

When the feed ends: if the user stopped it, or the feed ended on its own (broadcast over), status becomes `stopped` (`:103-104`). If the stop event came from `shutdown()`, status is left alone so `resume()` restarts it on the next boot (`:24-25`, `:57-60`). Any exception sets `status='error'` with `repr(err)` (`:105-107`). The worker always removes itself from `workers` (`:108-110`).

**Stop** (`sessions.py:62-69`): adds the id to `user_stopped` and sets its event; if there is no running worker, writes `stopped` directly. `Pusher.tick` calls it for each id in Fiber's `stop` list.

**Shutdown** (`sessions.py:71-76`): sets every stop event, joins each thread with a 10 s timeout.

A restart resumes each live session "on the same clock and the same seq" (`speech/README.md:139`); the test `test_a_restart_resumes_live_sessions_on_the_same_clock_and_cursor` checks that `started_at` and `source_id` are unchanged, seqs stay `1..n`, and segment times never go backwards (`test_push.py:221-233`).

#### 1.4 Audio capture (`feed.py`)

- `resolve(url)` calls yt-dlp with `format: bestaudio/best`, `noplaylist`, `js_runtimes: {deno, node}` (yt-dlp runs YouTube's player JavaScript), and a silent logger (`feed.py:91-102`).
- `ffmpeg_audio(url)` (`feed.py:118-135`) re-resolves on every connection because the HLS URL expires. If the video is no longer `is_live` it raises `StreamEnded` instead of decoding the replay, which would transcribe the whole broadcast again from the start (`:121-125`). Otherwise it runs
  `ffmpeg -hide_banner -loglevel error -live_start_index -1 -i <hls> -vn -ac 1 -ar 16000 -f s16le -` and yields `stdout.read1(65536)` pieces; the process is killed in `finally` (`:127-135`).
- Constants: `RATE = 16_000`, `BYTES_PER_S = 32_000` (16-bit mono) (`feed.py:10-11`).

`Feed` (`feed.py:28-88`) cuts one or more connections into fixed chunks on one session clock:
- `chunk_bytes = int(chunk_s * 16000) * 2`; default `chunk_s = 30` (`:50`, `main.py:31`).
- On the first non-empty piece of a connection, `started_at` is set if unset, and the connection's `t0 = max(self.t, arrived - started_at)` (`:66-69`). A reconnect after a wall-clock gap jumps the clock forward and leaves a hole rather than pulling later speech earlier (`:31-33`; test `test_feed.py:52-54`).
- When a connection ends (normally or by exception), a remaining tail of at least 1 s is yielded as a short chunk; `self.t` advances past the tail even when it was too short to yield (`:79-83`; tests `test_feed.py:45-59`).
- Failures count only connections that produced no audio at all; one that produced audio resets the counter (`:84`). Backoff sleeps `min(60, 2**failures)` seconds, so 1 s after a connection that delivered audio, then 2, 4, 8 … for empty ones; after `max_failures = 8` consecutive empty connections it raises `RuntimeError("no audio after N attempts")` (`:85-88`), which marks the session `error`. `StreamEnded` returns cleanly (`:75-76`; test `test_feed.py:96-107`).
- The sleep is `stop.wait`, so a stop interrupts the backoff (`:49`).

#### 1.5 ASR and diarization

**Engine** (`engine.py:73-112`) loads models once, shared by every session:
- `WhisperModel(asr_model, device, compute_type)` (faster-whisper / CTranslate2) (`:85`). `model` string is `"faster-whisper <model> <compute_type>"` (`:83`).
- If diarization is on, `HF_TOKEN` must be set or the process exits (`:79-81`), and a `Diarizer` loads `pyannote/speaker-diarization-3.1` (`:13`, `:88`).
- One `threading.Lock` serialises GPU work across sessions. `open()` returns a `Transcriber` whose ASR and diarize callables run inside `on_gpu`, which holds the lock and adds only the time spent holding it to `transcriber.compute` (`:101-112`). So RTF excludes time spent waiting for other sessions.

**Transcription** (`asr.py:39-43`): audio is int16 PCM scaled to float32, then
`model.transcribe(audio, language="en", word_timestamps=True, condition_on_previous_text=False, vad_filter=True)`.
Beam size and VAD parameters are faster-whisper defaults. The docstring says the VAD filter "keeps music beds from becoming hallucinated text". Output is a list of whisper segments, each a list of chunk-relative `Word(t0, t1, text)`.

**Cleaning and placement** (`asr.py:8-32`): `NOISE` strips `[...]`, `(...)` and `♪♫`; text with no word characters left becomes empty (`:17-20`). `place()` drops whisper segments that are all noise, drops noise words, clamps word times to the chunk length, and shifts them by `chunk.t0` onto the session clock (`:23-32`; test `test_feed.py:9-21`).

**Diarization per chunk** (`engine.py:31-47`):
1. Without a diarizer, each whisper segment becomes one `Segment(t0, t1, text, speaker=None)` (`:33-34`).
2. With one, `turns()` keeps a rolling float32 buffer of the last `diarize_window_s` seconds of contiguous audio (60 s by default; 30 s on `light`). If the chunk does not start where the buffer ends (more than 0.5 s off, i.e. after a reconnect hole), the buffer resets (`:40-41`). The chunk is appended and the buffer trimmed to the window (`:42-44`).
3. The whole buffer is diarized on every chunk (`:45`), so with 30 s chunks and a 60 s window each second of audio is diarized twice. `Diarizer.__call__` runs the pyannote pipeline with `return_embeddings=True` and returns local turns plus one centroid embedding per local label (`engine.py:66-70`). Loading the pipeline wraps `Pipeline.from_pretrained` in `torch.serialization.safe_globals([...])` because torch 2.6+ loads checkpoints weights-only (`engine.py:59-61`).
4. The session `Registry` maps local labels to session ids `S1, S2, …` (below), and turns are shifted onto the session clock; turns whose label got no id are dropped (`:46-47`).
5. Each whisper segment's words get speakers (`word_speakers`) and are split into segments by speaker (`split_by_speaker`) (`:36`).

Test `test_speakers.py:65-84` checks the rolling window: chunk at 10 s, next at 12 s with a 3 s window gives buffers of 2 s then 3 s with `audio_t0 = 11.0`, and a jump to 40 s resets the buffer.

**Word speakers** (`speakers.py:16-25`): each word takes the turn label with the largest positive overlap; a word no turn covers takes the previous word's label, and leading unlabelled words take the first label found.

**Splitting** (`speakers.py:28-47`): consecutive words with the same label form runs; a run shorter than `min_words=2` is treated as diarization jitter and merged into its neighbour; a run is also merged when its label equals the majority label of the previous part; a short first part merges forward. Each part's label is the majority of its words (tests `test_speakers.py:18-33`).

**Cross-window identity** (`speakers.py:50-82`, `Registry`):
- Each local embedding is normalised to unit length; NaN or zero-norm embeddings are skipped (that label then gets no id and its turns are dropped) (`:61-65`).
- Every (local label, known centroid) pair is scored by cosine similarity and sorted descending; pairs at or above `threshold` (default 0.7, flag `--speaker-threshold`, `main.py:30`) are matched greedily one-to-one, so two voices in one window never share an id (`:66-73`).
- Unmatched labels get a new centroid slot (`:74-78`). Matched centroids become the running mean of all unit embeddings assigned to them (`:79-81`).
- Ids are `S<k+1>` (`:82`). Centroids are never pruned or merged, so ids only grow over a session (the speakers test fixture shows labels up to `S11`, `test/speakers.test.ts:9-13`).
- The registry is per `Transcriber`, so per worker thread. After each chunk the worker saves every centroid and its count to the SQLite `voices` table (`sessions.py:99`). A resumed session restores them, so `S3` stays the same voice across a service restart (`sessions.py:87`, `engine.py:115`). Each sync also sends them to Fiber's `session_voices`.

#### 1.6 Hardware profiles, admission control and capacity

Profiles (`main.py:13-18`), applied as argparse defaults so any explicit flag overrides one setting (`main.py:34`; test `test_push.py:267-273`):

| Profile | device | ASR model | compute type | diarize | window |
|---|---|---|---|---|---|
| `max` (default) | cuda | `large-v3` | `float16` | on | 60 s |
| `balanced` | cuda | `large-v3-turbo` | `int8_float16` | on | 60 s |
| `light` | cuda | `large-v3-turbo` | `int8_float16` | on | 30 s |
| `cpu` | cpu | `small` | `int8` | off | 60 s |

Other flags: `--speaker-threshold 0.7`, `--chunk-s 30`, `--db` (`$SPEECH_DB` or `speech.sqlite`), `--sync-s 5` (seconds between pushes) (`main.py:30-33`).

Admission (`sessions.py:12-13`, `:51-52`): `LOAD_LIMIT = 0.8`. With at least one worker running, a new session is refused with `Full` if no RTF has been measured yet, or if `(workers + 1) * mean_rtf > 0.8`. With no workers running, a session is always admitted. The `Full` message is `"<n> sessions use the GPU; measured capacity is <capacity>"`. The pusher reports it as a `full` refusal and tries no lower tier that round (section 1.2).

Capacity (`sessions.py:38-43`): `rtf()` is the mean of the last 20 chunk RTFs across all sessions; `capacity = int(0.8 / max(rtf, 1e-6))`, or null before the first chunk. Test `test_push.py:236-255` with a fake RTF of 0.25: the second session is refused until a chunk is measured, then sessions 2 and 3 are admitted, the fourth gets `Full` "measured capacity is 3", and starting session 0's URL again returns its existing id (dedupe runs before admission).

The `rtfs` deque is never cleared, so after all sessions end the last measured RTF still governs the next admissions.

#### 1.7 SQLite store (`store.py`)

Opened with `check_same_thread=False`, autocommit (`isolation_level=None`), `journal_mode = wal`; one Python lock guards every query (`store.py:72-76`). The README warns WAL fails on `/mnt/` (Windows) drives in WSL (`speech/README.md:123`).

```sql
sessions (id text pk, url, video_id, status check in (starting, live, stopped, error), error,
          started_at real /* unix seconds */, model, diarization int, created_at real,
          source_id text, acked_seq int default 0, delivered int default 0)
segments (session_id references sessions, seq int, t0 real, t1 real, text, speaker,
          primary key (session_id, seq))
voices   (session_id references sessions, speaker, embedding blob /* float32 */, n int,
          primary key (session_id, speaker))
```
(`store.py:10-41`)

A store from before the push link has no `source_id`. On open, the store adds the three push columns and marks every `starting`/`live` session `stopped`, because a session without a source has nothing to be reported under (`store.py:77-85`; test `test_push.py:205-218`).

- `append()` runs `begin immediate`, reads `max(seq)`, inserts the batch as `last+1 … last+n`, commits; so `seq` is gapless and increasing per session (`store.py:132-145`). A chunk that yields no segments writes nothing.
- `get()` computes `last_seq` and `last_t1` with a `left join … max()` over that session's segments on every call (`store.py:97-106`).
- `active(url=None)` lists `starting`/`live` sessions, optionally for one URL, oldest first (`store.py:108-114`).
- `active_sources()` is the set of `source_id`s with a `starting`/`live` session (`store.py:116-119`).
- `undelivered()` lists sessions with a `source_id` and `delivered = 0`, oldest first (`store.py:121-125`).

#### 1.8 Tests

`uv sync && uv run pytest` needs no GPU and no network (`speech/README.md:193-199`): `test_push.py` uses a `FakeEngine`, an endless silent audio source with `chunk_s=0.1`, and a fake `Fiber` that stores what it is sent and acks the highest `seq` (`test_push.py:16-80`); `test_feed.py` drives `Feed` with fake connections and a fake clock; `test_speakers.py` covers word assignment, splitting, the registry and the rolling diarization window.

---

### 2. Deployment

**Network and env.** The GPU host opens no port. It only makes outbound HTTPS requests to `$FIBER_URL/speech/sync`, so it works behind campus NAT. GPU host env: `FIBER_URL` and `SPEECH_TOKEN` (both required, `main.py:40-42`), `HF_TOKEN` (required when diarizing), `SPEECH_DB`, `SPEECH_ARGS` (extra flags for the systemd unit), and `FIBER_SPEECH_VENV` (venv for `run.sh`). Fiber host env: the same `SPEECH_TOKEN`, and optionally `SPEECH_PORT` (default 3200) (`src/speech.ts:138-139`), plus `FIBER_WINDOW_S` (section 3.5). The web app reads `FIBER_ADMIN_TOKEN` for the `/status` speech switches. Neither `SPEECH_TOKEN` nor `SPEECH_PORT` is in `.env.example`.

**Fiber host.** `pnpm start` runs `fiber speech serve` as its `speech` task (`scripts/start.ts:12-13`), and restarts it 10 s after it exits (`scripts/start.ts:57-60`). It listens on `127.0.0.1:3200` only. The reverse proxy on the AWS production server terminates HTTPS for `fiber.ag` and sends `/speech/*` to `localhost:3200` and everything else to the web app on `localhost:3100`.

**`deploy/run.sh`** (`speech/deploy/run.sh:1-7`): uses `$FIBER_SPEECH_VENV` (default `~/.venvs/fiber-speech`), asks Python for the paths of the `nvidia.cublas.lib` and `nvidia.cudnn.lib` packages that torch's wheels installed, prepends them to `LD_LIBRARY_PATH` (CTranslate2 loads cuBLAS 12 and cuDNN 9 from the library path), and `exec`s `fiber-speech "$@"`.

**systemd user unit** (`speech/deploy/fiber-speech.service`): `WorkingDirectory=%h/fiber-speech`, `EnvironmentFile=%h/.config/fiber-speech.env`, `PATH` with `%h/.deno/bin` first (systemd lacks the per-user deno that yt-dlp needs), `PYTHONUNBUFFERED=1` (otherwise journald shows nothing until exit), `HF_HUB_DISABLE_XET=1` (hf-xet downloads stall on some networks), `ExecStart=%h/fiber-speech/deploy/run.sh $SPEECH_ARGS`, `Restart=always`, `RestartSec=10`, `WantedBy=default.target` (`:11-27`). `loginctl enable-linger` keeps it up after logout.

**Docker** (`speech/Dockerfile`): base `nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04`; apt `ffmpeg`, `ca-certificates`; `uv` 0.9.5 and `deno` 2.1.4 copied from their images; `HF_HOME=/data/hf`; `uv sync --frozen --no-dev` in two layers (deps, then project); `VOLUME /data`; entrypoint `uv run --frozen --no-dev fiber-speech --db /data/speech.sqlite`. The image exposes no port. The README's `docker run` passes `--gpus all`, the env file and a `fiber-speech` volume, and publishes no port (`speech/README.md:158-162`). The image does not set the unit's `PYTHONUNBUFFERED` or `HF_HUB_DISABLE_XET`, and relies on the base image's CUDA libraries instead of `run.sh`.

**WSL2 setup script** (`speech/deploy/setup-wsl.sh`), idempotent; `NO_DIARIZE=1` skips Hugging Face:
1. `nvidia-smi -L` must list a GPU; if PID 1 is not systemd, it writes `/etc/wsl.conf` with `systemd=true` and asks for `wsl --shutdown` (`:16-21`).
2. apt installs ffmpeg, unzip, git, curl, Python 3.12 (deadsnakes PPA if needed); installs deno (`:23-35`).
3. Symlinks `~/fiber-speech` to the repo's `speech/` (`:37-38`).
4. Creates the venv, installs `requirements.txt` with `TMPDIR` on disk because WSL's `/tmp` RAM disk cannot hold the 888 MB torch wheel, installs the project with `--no-deps --force-reinstall`, and fails unless `torch.cuda.is_available()` (`:40-48`).
5. Writes `~/.config/fiber-speech.env` (mode 600) through `set_var`, which never echoes values: generates `SPEECH_TOKEN` once with `openssl rand -hex 32`, sets `FIBER_URL` once (from `$FIBER_URL`, default `https://fiber.ag`), always sets `SPEECH_DB=~/.local/share/fiber-speech/speech.sqlite`; with `NO_DIARIZE=1` sets `SPEECH_ARGS=--no-diarize`, otherwise keeps an existing `SPEECH_ARGS` and prompts (hidden input) for `HF_TOKEN` if none starting `hf_` is present (`:50-72`).
6. Pre-downloads `Systran/faster-whisper-large-v3`, checks `whoami` and that `config.yaml` of both gated pyannote repos is downloadable, with specific fix-it messages (`:74-98`).
7. Installs, enables and restarts the unit, enables linger, and waits up to 3 minutes (90 x 2 s) for the journal line `fiber-speech pushing to`. On failure it dumps 40 journal lines (`:100-116`).
8. Prints the push URL, tells you to put the same `SPEECH_TOKEN` in fiber's `.env` on the Fiber host, warns that every push gets 401 until it does, and lists the remaining Windows steps (`:117-130`).

The Windows-side steps (README `:19-53`): `wsl --install -d Ubuntu-24.04`, the normal Windows NVIDIA driver only, a Task Scheduler job `wsl.exe -d Ubuntu-24.04 --exec sleep infinity` at startup so WSL's VM (and systemd) stays up, and no sleep. `deploy/setup-windows.ps1` does the last two and opens no firewall port (`setup-windows.ps1:1-4`). WSL's default NAT networking is enough, because the service only dials out. The bearer token travels over HTTPS to Caddy.

**Updates.** `deploy/update.sh` restarts the unit after a change under `speech/` and waits for the same `fiber-speech pushing to` journal line (`update.sh:49-58`). `deploy/deploy.sh` pushes the branch and runs `update.sh` over SSH (`deploy.sh:8-9`).

---

### 3. The Node side

#### 3.1 The receiver (`serveSpeech`, `src/speech.ts:138-177`)

`fiber speech serve` (`src/cli.ts:675-680`) calls `serveSpeech(db)`, which throws unless `SPEECH_TOKEN` is set. It starts a `node:http` server on `127.0.0.1:${SPEECH_PORT ?? 3200}` and logs `speech: listening on 127.0.0.1:<port>/speech/sync`. Every request is answered with JSON:
- Anything but `POST /speech/sync` gets 404 (`:145`).
- The `Authorization` header is compared with `Bearer <token>` through `timingSafeEqual` over SHA-256 digests, so the comparison does not leak the token length. A mismatch gets 401 (`:136`, `:140`, `:146`).
- A body over 8 MiB gets 413 and the connection closes (`:135`, `:147-156`).
- `parseSync` checks every field and type. A session may carry at most 500 segments, in ascending `seq`. A failed check or bad JSON gets 400 with the path of the bad field, such as `sessions[0].segments[2].seq: expected a non-negative integer` (`:25-73`, `:157-162`).
- An error while storing gets 500 `sync failed`, and the GPU host resends the same data on its next tick (`:163-168`).

The test `the sync endpoint needs the bearer token and a well-formed body` covers the 401, 404 and 400 answers (`test/stream.test.ts:201`).

#### 3.2 Storing a sync (`applySync`, `src/speech.ts:112-133`)

1. Upserts the single `speech_host` row (`id = 1`) with the request's `host` plus `refused`, and `seen_at = now()` (`:113-117`). This row is the GPU host's heartbeat.
2. Stores each session it accepts: a `live` session whose `source_id` is a `kind='stream'` source, or a `video` session whose `(video_id, source_id)` is a row of `videos`. Either is accepted with the source switched off, so a stopped session still delivers its last segments. Any other session is logged as `speech: skipped session <id>: …` and left out of `acked`. Tests: `a session for an unknown source is skipped and the rest of the sync is stored` (`test/stream.test.ts`), `a session that does not match its source is skipped` (`test/speech-sources.test.ts`).
3. Reads the answer's `streams` and `videos` (section 1.2 table).
4. Lists `remote_id`s of sessions still `starting`/`live` that either have `stop_requested` or are `live`-kind sessions of a stream source with `speech` off, oldest first, as the answer's `stop`.

**Speech switch.** `sources.speech` (migration 036) is the operator's per-source switch, flipped with `fiber speech on|off SOURCE` or the `/status` toggle (Part 5). It applies to `kind='stream'` sources only (migration 047 switched every other source off). The migration turns every existing stream on; `fiber seed` writes the registry's `speech` (default: on for a stream) only when it inserts a new source, so a reseed never resets a switch. A recorded video is never reached through this switch: it is a link an operator adds, run by the stream box (section 3.7), and `/speech/sync` offers no videos and takes no video session.

`storeSession` (`:77-110`) writes one session in one transaction:
- Upserts `stream_sessions` on `remote_id`. A row already `stopped` or `error` keeps that status, so a late retry of an older request never reopens it. `started_at` keeps its first value; `error` and `asr_model` take the new ones (`:79-87`).
- Inserts the segments with `unnest(...)` and `on conflict (session_id, seq) do nothing`, so a resent segment is ignored (`:88-96`).
- Upserts each voice into `session_voices` on `(session_id, label)`, and touches `updated_at` only when `n` or the embedding changed (`:97-103`).
- Sets `last_seq` to the highest stored `seq` and returns it as the ack (`:104-108`).
- A `video` session is skipped (`accepts`): recorded videos reach Fiber only through `/api/box/ingest`.

Because segments and status land in the same transaction, windowing never reads a session as stopped before its last segment is stored. Tests: `a sync records a new session for its source, stores its segments and voices, and acks the highest seq`, `a retried sync changes nothing, and a later batch acks past the earlier one`, and `a final status lands with its last segment, and a late retry of an older batch never reopens the session` (`test/stream.test.ts:97-147`).

When two sources resolve to the same broadcast (for example `bloomberg-live` with a watch URL and `bloomberg-live-channel` with `/live`, `registry/sources.json:16-17`), the GPU host returns the existing session for the second source, so the source that comes first in tier and id order owns it.

#### 3.3 Operator commands

`fiber stream stop <session id>` (`stopStream`, `src/speech.ts:179-184`) sets `stream_sessions.stop_requested = true` for a session with a `remote_id`, and prints that the GPU host stops it on its next sync and sends its last segments. An unknown id throws. The session stays in every answer's `stop` list until the host reports it `stopped` or `error` (test `stream stop asks the GPU box to stop a running session until it reports it stopped`, `test/stream.test.ts:170`). Nothing in Fiber starts a session by hand: the GPU host starts one for any stream source that is live.

`fiber stream status` (`streamStatus`, `src/speech.ts:188-210`) reads `speech_host`. It prints `speech: never heard from the GPU box`, or `speech: last heard <n> s ago; profile …, <asr> on <device>, diarization on|off; <active> live of <capacity|?> it can carry (rtf …)` followed by one line per refused source with its reason and message. Then it prints one line per local session with segment and pending (unwindowed) counts. It marks sessions without `remote_id` as `local`, and running sessions with `stop_requested` as `stopping` (test `test/stream.test.ts:182`).

The status page reads the same `speech_host` row (Part 5, section 6).

#### 3.4 Postgres tables

| Table | Columns | Migration |
|---|---|---|
| `stream_sessions` | `id uuid pk`, `source_id → sources`, `video_id`, `started_at`, `status` (`starting/live/stopped/error`), `error`, `asr_model`, `created_at`; `remote_id text unique`, `last_seq bigint default 0`;; `stop_requested boolean default false` | `003_stream.sql:4-13`, `004_stream_remote.sql:1-2`, `005_stream_speakers.sql:13`, `035_speech_push.sql:1` |
| `speech_host` | one row, `id int pk check (id = 1)`, `health jsonb` (the last sync's `host` plus `refused`), `seen_at timestamptz` | `035_speech_push.sql:3-8` |
| `stream_segments` | `id bigserial pk`, `session_id → stream_sessions`, `t0`, `t1`, `text`, `windowed bool default false`, `created_at`; `speaker text`, `seq bigint`, `unique (session_id, seq)` | `003_stream.sql:15-23`, `004_stream_remote.sql:4-6` |
| `stream_speakers` | `(session_id, label) pk`, `name`, `role`, `entity_id → entities`, `evidence`, `call_id → llm_calls`, `updated_at` | `005_stream_speakers.sql:1-11` |
| `items.stream_session_id` | `uuid → stream_sessions` | `005_stream_speakers.sql:15` |
| `signals.speaker_label` | `text` (the `Sn` label of the turn a quote came from) | `005_stream_speakers.sql:30` |

Migration 003 also widens `sources.kind` to allow `'stream'` (`003_stream.sql:1-2`). Indexes: partial `stream_segments_pending (session_id, t0) where not windowed` (`003:25`), partial `stream_segments_windowed (session_id, t0) where windowed` and `items_stream_session_published (stream_session_id, published_at) where stream_session_id is not null` (`013_move_via_and_stream_indexes.sql:5-6`), the latter two for `fiber moves`, which rebuilds each stream claim's timed segments from the windowed segments between its item and the next item of the session (`src/moves.ts:43-55`). Migration 005 backfills `items.stream_session_id` by assigning each stream item to the last session of its source that started at or before it, with a one-second tolerance (`005_stream_speakers.sql:17-28`). `seq` and `speaker` are nullable because 003 predates the remote service; `stream status`'s `local` marker refers to such sessions.

#### 3.5 From segments to window items (`src/poll.ts`)

**Windowing** (`windowStreams`, `src/poll.ts:99-126`). It selects sessions with `started_at` set and at least one unwindowed segment, computing `final = status in ('stopped','error')` and `clock = max(t1)` over all the session's segments (`:100-106`). Pending segments are read ordered by `t0, seq, id` (`:108-111`).

**`closedWindows`** (`src/poll.ts:47-59`), with `WINDOW_S = 90` (`:45`):
- A window starts at the first pending segment's `t0` and ends at `t0 + spanS`.
- If the session is not final and `clock < end`, it stops: a window is cut only once the stream clock has passed its end, so segments still arriving are not split off (`:43-44`).
- It takes every pending segment whose `t0 < end`. The window's `t0` is the first segment's `t0` and its `t1` is the last segment's `t1`, which can run past `end`.
- The next window starts at the next pending segment. Windows tile without overlap; their boundaries follow segment starts, not a fixed 90 s grid.
- A final session flushes everything, including a short last window (tests `test/stream.test.ts:11-34`).

There is no overlap between windows. A quote that straddles a boundary is split across two items.

**Span** (`windowSpan`, `src/poll.ts:93-97`): `FIBER_WINDOW_S` overrides 90; it must be a finite number `>= 30` or it throws.

**Body** (`turnLines`, `src/poll.ts:68-75`): one line per speaker turn, consecutive segments of the same speaker joined, each prefixed `[mm:ss Sn]` with the offset from the window start; without diarization, `[mm:ss]` only. `mmss` has no hour field (`:64`).

**Item** (`windowItem`, `src/poll.ts:77-90`):
- `id = sha256("<session uuid>:<floor(window t0)>")` (`:82`).
- `url = https://www.youtube.com/watch?v=<video_id>&t=<floor(t0)>`.
- `title = "<Source Name> HH:MM-HH:MM UTC"`, the source id title-cased with dashes as spaces, wall times from `started_at + t`.
- `published_at = started_at + t0` (millisecond precision).

Each window is written in one transaction: `insertItem(..., sessionId)` (triage by alias matcher over title and body; `triage='in'` if any entity matched, else `out`; mentions inserted only when the row was new), then all its segments are marked `windowed = true` (`src/poll.ts:115-120`, `:10-27`). The test runs `windowStreams` twice and checks each window item is created once, `published_at` is `14:01:35.500Z` for a window at `t0=95.5`, two sessions of the same video both get a `&t=0` window, and the segment at 186 s stays pending because the clock (200) has not passed 276 (`test/stream.test.ts:36-81`).

**The collision fix.** The window id was `sha256("<video_id>:<floor(t0)>")` until commit `d60c545` ("fix(stream): key window items by session, not video", 2026-12-04) changed it to the session uuid (verified with `git show d60c545`). Stream time restarts at 0 for each session, so a second session on the same 24/7 video produced the same ids as the first; `insertItem` uses `on conflict (id) do nothing`, and the transaction still marked the segments windowed, so those windows were silently lost. The second-brain note records the live run losing the windows at 0, 90 and 180 s and says repairing existing data and checking stream completeness after the fix were not verified (`second-brain/Fiber/2026_12_04-fiber-stream-window-id-collision.md`). The current code still marks segments windowed whether or not the item row was inserted (`src/poll.ts:117-118`); the fix removes this collision but does not change that behaviour. The test fixture adds a second session of the same video to cover it (`test/stream.test.ts:54-57`, `:71-75`).

#### 3.6 Speakers: the box names a voice, Fiber links the name to a person


Fiber makes no naming call. The stream box (`stream/`) has the audio and the video, so it decides what each voice label is called, from the transcript and from on-screen name captions, and pushes the result to `/api/box/ingest` (`web/lib/box.ts`): one `stream_speakers` row per label with `name`, `role` (the role and organisation a caption or an introduction gave, such as "Asset Manager, JP Morgan"), `method` (`caption`, `voiceprint` when the box recognised the voice from the people `GET /api/box/voices` gave it, `description` when a recorded video's chapters or title proved the name, `thumbnail` when a card on a recorded video's thumbnail did (section 3.7), or `transcript`), `confidence` and `evidence`, `promo` while a voice is reading promos or idents (it is then linked to no person, matched to nobody and stores no voiceprint), plus one `session_voices` row per label with that voice's voiceprint.

Checking a name. Each `stream_speakers` row keeps what the box sent with the name: `method`, `confidence` (how sure the box is of the name) and `evidence` (the words or caption text). The link to a person has its own `link_confidence`, set by `assignSpeakers`. For a caption name the box also sends the crop it read, kept one per speaker in `speaker_captions` (`040_speaker_proof.sql`) and served by `GET /api/streams/caption/<session>/<label>`. The `/streams` page shows all of this per turn (role under the name, a button that opens the proof), marks a name that is a first name only, has no role, or has no person, and heads the feed with each source's newest session: the share of turns with a named speaker, the share linked to a person, how the voices were named, and how many names need a look (`web/lib/stream-feed.ts`, `feedQuality` in `web/lib/streams.ts`).

Fiber has the people, so three code-only steps of `pipelineOnce` (`src/pipeline/run.ts`) turn names into identities:
1. **`matchVoices`** (`src/pipeline/voiceprints.ts`): a voice the box has not named, heard in at least `MIN_N = 3` windows, is compared by cosine similarity with the voiceprints of people from other sessions. A best match of `MATCH = 0.75` or more that leads the next person by `MARGIN = 0.05` names the voice as that person (`method = 'voiceprint'`) and gives it the role that person last held. Anything less leaves it unnamed.
2. **`assignSpeakers`** (`src/pipeline/speaker.ts`): each named, unlinked row is linked to a person with `speakerEntity` (the registry person with that full name, else the person entity made for that name before, else, for a caption, a description or a human name only, a new one; a first name alone links nobody, a transcript name never makes a new person, and titles and a bracketed party tag are dropped, so "Rep. Jason Crow (D)" is Jason Crow), and each conversation span by a linked voice gets that person. `method` stays as the box sent it.
3. **`storeVoiceprints`**: each person the box named from a caption, or a human set, gets one voiceprint per session, and a voiceprint whose voice is no longer that person's is removed. A transcript name, a description name or a voiceprint match never creates a voiceprint, so a misheard name or a wrong match cannot reinforce itself, and `matchVoices` never renames a voice the box named from a description. These voiceprints are what the box names returning voices by (`knownVoices` in `web/lib/box.ts`).

In the v1 path, `streamSpeakers` (`src/extract.ts`) loads the session's named speakers before each stream item and adds their linked people to the item's entity candidates. `fiber speakers [SESSION]` lists a session's labels and names; `fiber identity` runs the three steps above on their own.

**Using the names in extraction** (`src/extract.ts:75-90`, `:115-130`): the item body is rewritten by `relabel` so named turns read `[01:02 S2 = Guy Johnson, Bloomberg anchor]` (`src/speakers.ts:62-70`). For each extracted stream signal, `speaker_label` is the label of the first body line containing the quote, or containing its first eight words when the quote straddles lines (`speakerFromQuote`, `src/speakers.ts:76-91`); `speaker_entity_id` is that label's linked entity from `stream_speakers`, never the model's own speaker guess (`src/extract.ts:75-76`, `:122-123`). `fiber speakers backfill` fills `speaker_label` for older stream signals the same way (`src/speakers.ts:234-253`). `speakerFromQuote` has a copy in `web/lib/format.ts:131`; both test files run the same cases so they cannot drift (`test/speakers.test.ts:73-88`, `web/lib/format.test.ts:73-88`).

#### 3.7 Video runs: a YouTube link on the stream box

A recorded YouTube video goes through the same box as a live stream, as a **video run**. The slots (5, `box_settings.slots` and the box's `MAX_SLOTS`) are shared: live streams come first, and queued videos take what is left.

**Queueing.** `fiber videos add URL [--images]`, or the Video runs block on `/status` (admin only, `POST /api/videos`), writes one `videos` row with `origin = 'link'` under the source `youtube-links` (`kind = 'video'`, migration 046). A link is a watch, `youtu.be`, `/live/`, `/shorts/` or `/embed/` URL of one video; a channel or a playlist is refused with "not a YouTube video URL". Fiber looks nothing up on YouTube: the row's title is the link until the box reports the real one. `images` (default off) asks the box to read on-screen name captions, which is worth its cost only for news programmes. `fiber videos cancel VIDEO_ID` or the Cancel button sets `status = 'cancelled'`. The link rule and the two writes exist twice, in `src/videos/links.ts` and `web/lib/video-runs.ts`, because `web/` cannot import `src/`; `web/lib/video-runs.test.ts` and `test/video-runs.test.ts` hold them together. There is no other way in: the channel listing and the YouTube captions fetch were removed (migration 047 deleted the listed uploads that were never read and kept the read ones as ordinary videos), and the old speech sync (`src/speech.ts`) offers no videos.

**The plan.** `GET /api/box/plan` (`loadPlan`, `web/lib/box.ts`) answers `videos: [{video_id, source_id, url, images, requested_at}]` beside `streams`: link rows that are `pending`, or `error` with fewer than 3 attempts, oldest request first. A running video stays listed, so a link that leaves the list while it runs was cancelled, and the box stops it.

**On the box.** The scheduler (`stream/worker/src/schedule/decide.ts`) keeps running streams, then running videos, then starts new streams by priority, then queued videos oldest first. A running video is never stopped for a stream; it stops only when it left the plan or the slots were lowered. A video session runs with `diar_mode: 'whole'`: the audio is read as fast as it downloads, transcribed, and the speakers are separated in one pass over the whole file at the end, one recording at a time. A stream that is still live and a recording over 4 hours are refused. The speakers are named once, at the end (`stream/worker/src/ingest/video-namer.ts`), from the transcript and from what the publisher wrote: a name needs a transcript line that says it (`quote`), a chapter line of the description whose range that voice holds (`chapter`: at least half the talk in the range, and more talk inside it than outside), or a title that presents exactly one person as the speaker ("with", "by", or the name beside a firm) when one voice has 90% of the talk (`sole`). The last two are stored with `name_source = 'description'`. A list of hosts proves nothing. A known voice and a caption name outrank this pass. Promo detection is off for a video. Before that call the box reads the video's **thumbnail** once (one vision call): the cards a conference upload prints, each a photo, a name, a role and sometimes a MODERATOR tag. Those names give the spelling and the role to a voice the transcript named, the moderator is named from a line of theirs that moderates, and when the thumbnail shows as many people as there are voices with 5% of the talk and only one voice is left, it is the one person left. These are stored with `name_source = 'thumbnail'` (`stream/docs/how-it-works.md`, "The thumbnail"). A run with `images` set also reads the **cards in the video itself**, such as a title slide that prints the speaker before anyone talks. Their people join the thumbnail's; a card of one person names the voice that holds most of the talk after it, and a first name a host says ("James") is the printed person of that first name. These are also `thumbnail` names ("Cards in the video").

**The push.** A session in a batch carries `kind` (`live` or `video`), `complete`, `error_kind` (`failed`, `blocked` or `stopped`) and `media` (title, channel, description, chapters, tags, upload time, length). A video is sent as `live` with no turns while it runs; its turns are settled all at once when the run is complete, and the batch with the last turn carries `status: 'stopped', complete: true`. The heartbeat's `running[]` has each session's `kind`, `video_id` and, for a video, `progress {read_s, duration_s}`; `queued` counts waiting videos, and `videos_blocked` is set while YouTube refuses the box and video runs are held back.

**In Fiber** (`applyVideoSession`, `web/lib/box.ts`). A video session is accepted only for a `videos` row of that source. A session that carries `thumbnail` stores the picture and its people in `video_thumbnails` (migration 049), and one that carries `cards` stores each card the video showed in `video_cards` (migration 052). Its `started_at` is the video's upload time, so `said_at` is when the words were published. The first final status settles the row once: complete sets `status = 'fetched'`, `session_id` and the title, channel, description, upload time and length the box read; `failed` sets `error` and counts an attempt (the run is given up after 3); `blocked` and `stopped` only record why, and count nothing. A cancelled or fetched row is never touched. A video run again holds its earlier session until the new run is fetched; then the claims extracted from the earlier session's windows are retracted, and that session is never argued again (`pendingWindows` leaves out a `video` session that is no longer its video's). Turns are stored `windowed = true`, so only `buildStreamEpisodes` reads them, and it makes the episode, titled with the video, once `videos.session_id` is set. From there the pipeline is the live one, with these differences (`video-v4`). A video has no noise step: every turn is conversation without a model call (`labelVideoTurns`, `src/pipeline/noise.ts`), and only a label set by a person or the clean agent takes a turn out. Each 3-minute window sees the whole talk's entities as candidates (its 30 most mentioned, its speakers, and whatever earlier windows' claims are about), not only the names said in those three minutes. And the model may propose a person, an organisation or a topic the registry lacks (`new_entities`, as articles do; a topic is video-only), which code creates or matches to an existing entity. The entities a video's title and description name are candidates of every window too, since the speech-to-text may write a name apart ("z cash") where the publisher printed it ("ZEC"). A window after the first is also shown what came before it (`loadWindowInput`, `earlier`): the last turn of the window before, because a window can start in the middle of a sentence, and the claims the earlier windows filed, each under an id (`e` and the claim's id). It may not file those again, and may link to them, so a rebuttal in minute nine attacks the claim made in minute two. A plan or a forecast with a time is filed as a prediction, so it comes due and is checked. The time decides what a statement about the future is (`video-v4`): a date or period the speaker gave is the prediction's `target_time`; a rough horizon ("soon", "in the next few years") is turned into a date by a fixed table in the prompt and marked `time_estimated` in the prediction, which pages show as "about" that date; a price call on a candidate asset with a number and no time at all ("Solana will reach $500") is an open call, a price prediction with no `target_time`; and anything else with no time is not a prediction: a plan is filed as a fact worded as a plan ("plans to"), a forecast about a market as an opinion. An open call never comes due, so the verdict pass looks at each one once a day (`openCallsOnce`, `src/verdicts/run.ts`, last look in `open_call_checks`, migration 057): the day the price touches the bar it gets a true verdict, and until then none, since an open call can never be false. The same version asks that every number, date and name in a statement sits inside its quote, that a claim is about its subject and not its speaker, that a garbled word is not turned into a name or a number, and that a link passes the test "to, because from". Because speech-to-text cuts a turn at a length and not at a sentence, a quote that sits in the turn of the same voice next to the cited one, or runs across the cut between them, is filed rather than dropped (`quotedTurn`, `src/pipeline/merge.ts`), and a proposed entity named by its bare key is read as that proposal (`qualifyNewKeys`). A call that fails on the account (no credit, an expired login, a rate limit; `ACCOUNT_ERROR`, `src/pipeline/run.ts`) does not count towards a subject's three attempts, and the first one stops the arguing of that pass. A new video prompt version does not read the videos again on its own, which would spend a burst of calls the moment it shipped: a window an older version read is read at the new one only once a re-read of its video is asked for (`fiber videos reread <VIDEO_ID... | --all>`, `requestReread`, which notes the version in `videos.reread_version`). A window never read is read without asking. The video judge (`prompts/review/v5.md`) is shown each turn's voice label. A name read off a caption, a description or a thumbnail is spelt by the publisher, so linking it may create the person (`assignSpeakers`); a name only heard may not. Each pass then copies the card of every linked `caption` or `thumbnail` speaker onto its person (`adoptCards`, `src/pipeline/cards.ts`): the card's role becomes the profile headline (a new profile of source `card`, or over a `stream` or `none` one; a profile from a pinned Wikidata item or set by hand is never touched), the thumbnail photo (or, for a speaker the thumbnail does not print, the photo on the first card the video showed that prints them), cropped with sharp, becomes the person's picture when their profile and registry entry have none, and is shown before a picture the avatar agent found (migration 050), and the card is cropped as the proof of the name (`speaker_captions`, frame 1). `stream_speakers.carded_at` records the copy; a speaker updated since is copied again. A `card` person is never looked up again: enrichment skips them, even forced, and the avatar agent does not look for a card person who has the thumbnail photo. A speaker's role from a caption, a thumbnail or a person is preferred over one heard.

**Seeing it.** `/status` lists the runs with their state (queued with the place in line, running with how far the box has read, done, failed with the reason, cancelled) from `listRuns` (`web/lib/video-runs.ts`); `GET /api/videos` returns the same list. `/pipeline` draws both pipelines, "Live stream" and "Recorded video", as graphs.

**Reading it.** `/videos` (`web/app/videos/page.tsx`, `listVideos` in `web/lib/videos.ts`) lists every row of `videos` as cards: open runs first, then newest first, with a "With a transcript" filter, a title or channel search, and for an admin the same add form as `/status`. `/videos/[id]` shows one video: the YouTube player (the no-cookie embed with `enablejsapi=1`), pinned on wide screens, with the transcript under it. The transcript is `stream_segments` of the video's session shaped by `readableTurns` (`web/lib/video-transcript.ts`): consecutive segments of one voice form a turn, merged labels read as one voice, and long turns break into timed paragraphs. Clicking a time seeks the player by `postMessage` (`web/lib/youtube-player.ts`); while it plays, the paragraph being said is marked and kept in view until the reader scrolls. A Speakers panel gives each voice's share of the talk, first appearance and the proof of its name; a Claims tab lists the live claims evidenced by the video's spans, each with the second it was said (`videoClaimTimes`); About shows the description. A video without a transcript says why. A failed or cancelled run has a "Try again" button for an admin, there and in the Video runs block on `/status`, which queues it again with three fresh tries (the same `POST /api/videos`); a finished run has "Run again" in its Run panel (`rerun: true`), which replaces its transcript and claims when the new run is done; a signed-out reader is told only an admin can and gets the login. A few videos read from YouTube captions before links existed are kept: their transcript has no speakers and reads as plain timed paragraphs.

---

### 4. The live path to the browser

There are two live surfaces on the home page, both fed from Postgres. Neither talks to the speech service.

#### 4.1 LiveHero: the transcript panel

- Server render: `web/app/page.tsx:25` calls `liveStreams()` and renders `<LiveHero initial={streams} />` only when the list is non-empty (`:45`).
- `liveStreams()` (`web/lib/queries.ts:260-271`): takes the newest session per `video_id` (`distinct on (video_id) … order by video_id, created_at desc`), so a channel `/live` source and a watch-URL source for one broadcast show once; orders `status = 'live'` first, then newest; returns all `live`/`starting` sessions, or, when none is on air, only the single newest session so the hero keeps its place. `last_segment_at` is `max(stream_segments.created_at)`, the time Fiber stored the segment.
- `snapshot()` (`web/lib/queries.ts:273-299`): loads the session's `stream_speakers`, the last 120 segments by `id`, merges consecutive segments of the same name-or-label into turns (`mergeTurns`, `web/lib/format.ts:95-106`) and keeps the last 8 turns. `voices` maps label to `{name, role, evidence}`.
- `liveState()` (`web/lib/live.ts:7-11`): `stopped`/`error` → `ended`; `starting` → `starting`; `live` → `live` only if the last segment arrived within `LIVE_WINDOW_MS = 3 min`, else `reconnecting`.
- `GET /api/streams` (`web/app/api/streams/route.ts:1-7`) returns `liveStreams()` uncached (`force-dynamic`).
- `LiveHero` (`web/components/LiveHero.tsx:56-164`) polls `/api/streams` every `POLL_MS = 5000` with `cache: 'no-store'`; it ignores empty responses and swallows errors (`:60-73`). With more than one stream it shows a tab per stream with a pulsing dot for `live` and an amber dot for `reconnecting` (`:81-103`). If the picked session drops out, it falls back to the first stream (`:75-76`). Each turn shows the label chip (when unnamed) and `formatClock(t0)`, or the name with the label and an `Evidence` popover with the quoted evidence and role (`:119-137`). Turn text longer than 240 characters is cut to its last 240, starting at a word boundary with a leading ellipsis (`:10-17`). The right column embeds `youtube.com/embed/<videoId>?autoplay=0`, and a "Watch live" link opens the watch URL (`:141-161`).
- `StatusBadge` (`LiveHero.tsx:20-45`) shows Live, Reconnecting with "last update N min ago" or "no transcript yet", Starting, or Ended. It is also used on `/status` (`web/app/status/page.tsx:1`).

End-to-end delay for a spoken word to reach the hero is bounded by the 30 s chunk, ASR/diarization time, the 5 s sync and the 5 s browser poll.

#### 4.2 LiveFeed: new claims over SSE

This stream is not specific to broadcasts: it pushes every new visible signal that matches the page's filter and scope, including stream claims once `fiber extract` has run on their window item.

- `GET /api/signals/stream` (`web/app/api/signals/stream/route.ts:14-67`): parses the filter and scope from the query; the start cursor is the larger of `?after=` and the `Last-Event-ID` header, so an `EventSource` reconnect resumes from the last delivered id (`:18-19`). A `ReadableStream` runs `tick` every `POLL_MS = 3000` plus once immediately; a `busy` flag stops overlapping ticks (`:29-49`). Each tick runs `signalsAfter(after, filter, scope)` (`web/lib/queries.ts:233-243`: signals with `id > after`, ascending, at most `PAGE_SIZE = 50`), writes each as `id: <signal id>\ndata: <SignalView JSON>\n\n`, or `: ping\n\n` when there is nothing new, and advances `after` (`:36-41`). Request abort or stream cancel clears the interval and closes the controller (`:24-27`, `:50-61`). Headers: `text/event-stream`, `cache-control: no-cache, no-transform`, `connection: keep-alive`. Each open browser tab runs its own Postgres poll every 3 s.
- `SignalFeed` server-renders the first page and passes `afterId = maxSignalId()` (`web/components/SignalFeed.tsx:11`, `:23`); it is keyed by the query string, so a filter change remounts the feed.
- `LiveFeed` (`web/components/LiveFeed.tsx:15-73`) opens `EventSource('/api/signals/stream?<query>&after=<afterId>')`, prepends each new signal unless its id is already shown, and marks it `fresh` for highlighting (`:21-31`). "Load more" pages older signals through `/api/signals?cursor=…` (`:33-50`).

---

### Known gaps
1. **GPU path unproven.** The service README says the GPU path, Docker image, systemd unit and WSL setup have not run on a GPU host (`speech/README.md:17`).
2. **Speaker ids only grow.** Centroids are never pruned or merged, and each is a running mean that never forgets (`speakers.py:74-81`). Labels like `S11` appear in the test fixtures (`test/speakers.test.ts:9-13`).
3. **Each window is diarized repeatedly.** The whole rolling buffer (60 s) is re-diarized for every 30 s chunk (`engine.py:45`), and every run updates the registry, which roughly doubles diarization cost and the number of centroid updates.
4. **Lost windows can still happen silently.** `windowStreams` marks segments windowed even when `insertItem` hit `on conflict (id) do nothing` (`src/poll.ts:117-118`). The session-keyed id (`src/poll.ts:82`) removes the known collision, but any other id clash would drop transcript text without a log line. The note says repairing pre-fix data was not verified.
5. **`&t=` is session time, not video time.** The window URL is `watch?v=<id>&t=<floor(t0)>` (`src/poll.ts:84`), where `t0` counts from the session's first decoded sample. For a 24/7 stream the session may start hours into the video, so the link does not point at the quoted moment.
8. **Windows do not overlap.** Despite "window" suggesting a sliding view, windows tile on pending segment starts (`src/poll.ts:47-59`); a claim that straddles two windows is split. Window `t1` can exceed `t0 + 90`.
9. **`mm:ss` overflows past an hour.** `mmss` has no hour field (`src/poll.ts:64`), so the namer's 10-minute transcript, which uses absolute session time (`src/speakers.ts:182`), shows offsets like `75:10`. The `TURN` and `LINE` regexes accept an optional hour field that nothing produces (`src/speakers.ts:62`, `:74`).
10. **"Live" means "Fiber stored a segment recently".** `last_segment_at` is Postgres `created_at` (`web/lib/queries.ts:265`). If `fiber speech serve` stops or the push link fails, every stream shows Reconnecting after 3 minutes even if the GPU host is fine; if the service dies but `stream_sessions.status` still says `live`, the hero keeps showing it as Reconnecting indefinitely.
11. **Stale RTF governs admission.** The RTF deque is never cleared (`sessions.py:36`), so after every session ends the old mean still decides how many new sessions fit. With zero workers, a session is always admitted regardless (`sessions.py:51`).
12. **Stop overrides error.** `Manager.stop` on a session with no worker writes `status='stopped'` (`sessions.py:68-69`), replacing an `error` status and its meaning.
13. **English only.** `language="en"` is hard-coded (`asr.py:42`).
14. **Setup script pre-downloads the wrong model for non-default profiles.** `setup-wsl.sh` fetches only `Systran/faster-whisper-large-v3` (`:76`); `balanced`/`light` use `large-v3-turbo`, downloaded on first start. With `NO_DIARIZE=1` it overwrites `SPEECH_ARGS` with `--no-diarize`, dropping any chosen `--profile` (`:61-62`).
15. **Docker and systemd differ.** The Dockerfile sets neither `PYTHONUNBUFFERED` nor `HF_HUB_DISABLE_XET`, which the unit sets for log visibility and stalled downloads (`fiber-speech.service:17-19`).
16. **`.env.example` has no `SPEECH_TOKEN` or `FIBER_WINDOW_S`**, though the README tells you to put the token in fiber's `.env` (`speech/README.md:91`, `:168`).
17. **A session whose source left the registry is resent forever.** `applySync` skips a session whose `source_id` is not a stream source and leaves it out of `acked` (`src/speech.ts:122-126`). The GPU host then never marks it delivered, so every sync, every 5 s, resends it with up to 500 segments and logs another `speech: skipped session` line (`push.py:63-74`). Only adding the source back, or deleting the session from the host's SQLite, ends it.
18. **yt-dlp probes delay pushes.** `reconcile` probes each idle source inline in the sync loop (`push.py:90-95`; a `ponytail` comment notes it). With nine stream sources off air, a minute's round of probes runs in one tick, and segments wait for it.
19. **`pnpm start` restarts the speech task every 10 s without a token.** `serveSpeech` throws when `SPEECH_TOKEN` is unset (`src/speech.ts:139`), and `scripts/start.ts` restarts a task 10 s after a non-zero exit (`scripts/start.ts:57-60`). A Fiber host without the token logs the error every 10 s.
20. **`speakerFromQuote` exists twice** (`src/speakers.ts:76`, `web/lib/format.ts:131`), kept in sync only by duplicated test cases.
21. **SSE cost scales with tabs.** Each open feed tab runs its own `signalsAfter` query every 3 s (`web/app/api/signals/stream/route.ts:7`, `:48`); nothing is shared across connections.

## Part 3. The LLM pipeline

Scope: everything that turns a triaged-in item into stored, grounded claims ("signals"), tags those claims with markets, names stream voices, and measures all of it. Files: `src/llm.ts`, `src/prompt.ts`, `src/triage.ts`, `src/gate.ts`, `src/extract.ts`, `src/batch.ts`, `src/classify.ts`, `src/score.ts`, `src/speakers.ts`, `src/eval.ts`, `src/cli.ts` (commands), `prompts/**`, `eval/**`, `db/migrations/{002,005_stream_speakers,006_llm_cost,009_*}.sql`.


![What happens to an item in fiber extract: screened out, or extracted and each claim stored as unverified, duplicate or ok, and ok claims classified.](diagrams/claim-outcomes.svg)

Stream items also get their voices named before extraction (section 8). [Open the diagram as a page](diagrams/claim-outcomes.html).

Every model call, of every step, writes one `llm_calls` row (`step` ∈ `gate | extract | classify | speakers | roles | activities`).

---

### 1. `src/llm.ts`: one call surface, two transports

#### Interface

- `ClaudeRequest = { system, schema, user, model?: 'sonnet'|'haiku', thinking?: boolean }` (`src/llm.ts:9`). `MODEL = 'sonnet'` is the default (`src/llm.ts:3`).
- `ClaudeResult = { output: unknown, meta: ClaudeMeta }`, `ClaudeMeta = { model, duration_ms, usage, cost_usd, error }` (`src/llm.ts:10-17`).
- `RunClaude` is the injectable function type; every caller takes a `run` parameter defaulting to `runClaude`, which is how tests stub the model (`src/llm.ts:18`).

#### How it picks a transport

`runAny` (`src/llm.ts:140-143`): if `process.env.ANTHROPIC_API_KEY` is set, `runHttp`; otherwise `runOnce` (the `claude` CLI). No other switch exists.

#### CLI path (`runOnce`, `src/llm.ts:47-75`)

- Spawns `claude` with (`src/llm.ts:48-52`):
  `-p --model <sonnet|haiku> --output-format json --no-session-persistence --tools '' --setting-sources '' --strict-mcp-config --system-prompt <system> --json-schema <JSON.stringify(schema)> <user>`
  So: no tools, no user/project settings, no MCP servers, no session saved; structured output is enforced by the CLI's `--json-schema`. Model is the CLI alias (`sonnet`/`haiku`), not a pinned id.
- `exec` (`src/llm.ts:26-45`): stdin ignored, stdout/stderr captured; a `setTimeout` SIGKILLs the child after `TIMEOUT_MS = 240_000` (`src/llm.ts:6`, comment: a batch of five with thinking can exceed two minutes). Killed by signal → reject `claude killed by SIGKILL after 240000 ms`; non-zero exit **with empty stdout** → reject `claude exited <code>: <stderr[0:500]>`; non-zero exit with stdout → resolves and the JSON is parsed anyway.
- Env scrubbing, `childEnv` (`src/llm.ts:20-24`): removes `ANTHROPIC_API_KEY` (with it set, the CLI prefers it over the OAuth login and fails 401); when `thinking === false` adds `MAX_THINKING_TOKENS: '0'`. `thinking` undefined/true leaves the CLI default.
- Result parsing: `meta.model` is the key of `res.modelUsage` with the most `outputTokens` (the CLI also reports a small auxiliary model), falling back to the requested alias (`src/llm.ts:56-58`). `usage` keeps `input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens`; `cost_usd = res.total_cost_usd` (the CLI's own figure). `res.is_error` or missing `res.structured_output` throws `claude error: …` with `meta` attached (`src/llm.ts:71-73`); else `output = res.structured_output`.

#### HTTP path (`runHttp`, `src/llm.ts:77-138`)

- `POST https://api.anthropic.com/v1/messages`, headers `x-api-key`, `anthropic-version: 2023-06-01`, timeout `AbortSignal.timeout(240_000)` (`src/llm.ts:128-138`). Non-2xx → `anthropic HTTP <status>: <body[0:500]>`.
- Model ids pinned: `MODEL_IDS = { sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' }` (`src/llm.ts:78`).
- `buildRequest` (`src/llm.ts:96-106`): `max_tokens: 16000`, `system`, one user message, `output_config: { format: { type: 'json_schema', schema: apiSchema(schema) } }`. When `thinking === false`: `thinking: { type: 'between_tools' }` for Sonnet (Sonnet 5.5 rejects `disabled`), `{ type: 'disabled' }` for Haiku. `thinking` true/undefined sends no thinking field.
- `apiSchema` (`src/llm.ts:85-94`) recursively strips keywords structured outputs reject: `minLength, maxLength, minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf, maxItems`, and `minItems` when > 1 (`minItems: 1` is kept). The comment says callers' own checks (`isGrounded`, DB constraints) remain the guard.
- `parseResponse` (`src/llm.ts:108-126`): cost computed locally from `PRICES` (USD per Mtok: input, output, 5-min cache write, cache read): `claude-sonnet-5-5: [2, 10, 2.5, 0.1]`, `claude-haiku-5-5: [0.1, 0.5, 0.125, 0.01]` (`src/llm.ts:80-83`); unknown model → `cost_usd: null`. `stop_reason !== 'end_turn'` or no `text` block → throws with meta; else `JSON.parse(text)`.

#### Retries and failure shape (`runClaude`, `src/llm.ts:145-159`)

One immediate retry on any thrown error (no backoff, no error classification). If the second attempt also throws, it **does not throw**: it returns `{ output: null, meta: { model: req.model ?? 'sonnet', duration_ms: null, usage: null, cost_usd: null, ...err.meta, error: err.message } }`. Callers therefore always get a result and check `meta.error`.

#### Cost accounting into `llm_calls`

Table (`db/migrations/002_signals.sql:1-13`): `id, item_id (nullable), step, prompt_version, model, input text, output jsonb, error, duration_ms, usage jsonb, created_at`, index `(item_id, step, prompt_version)`. Every caller stores `usage` as `{ ...meta.usage, cost_usd: meta.cost_usd }`. Writers:

| step | prompt_version | writer | item_id |
|---|---|---|---|
| `gate` | `gate-v1` | `gateItem` `src/gate.ts:49-54` | item |
| `extract` | `v2`…`v6`, `v3` (batch) | `store` `src/extract.ts:111-116` | item (one row per item, batch cost split by share, `usage.batch = n`) |
| `classify` | `v1` | `classifySignal` `src/classify.ts:163-168` | the signal's item; `output.signal_id` identifies the signal |
| `roles` / `activities` | `roles-v2` / `activities-v2` | `askLabels` `src/enrich.ts:195-198` | null |

---

### 2. Prompt loading, templating, versioning (`src/prompt.ts`)

- Prompts are plain markdown system prompts under `prompts/<step>/vN.md`. Extraction prompts are loaded by `loadPrompt(version?)` (`src/prompt.ts:30-40`): lists `prompts/extract/`, keeps files matching `^v(\d+)\.md$`, sorts numerically, picks `version ?? EXTRACT_VERSION`, throws `no prompt <v> in prompts/extract (have v1, …)` if absent. Classify has an identical loader, `loadClassifyPrompt` (`src/classify.ts:54-66`). Gate, speakers, roles and activities read a hard-coded file on every call (`src/gate.ts:7,32`, `src/speakers.ts:11,184`, `src/enrich.ts:117,180,195`).
- `EXTRACT_VERSION = 'v5'` (`src/prompt.ts:26`) is the default live prompt, even though `v6.md` exists. History of the default (git `-G`): `v2` (48882e2) → `v4` (bacd803, "prompt v4 on Sonnet 5.5 via the current claude CLI") → `v5` (c0796c2). Commit 251c328 added v6 without changing the default.
- `SUCCEEDS = { v5: ['v4'], v6: ['v5', 'v4'] }` (`src/prompt.ts:28`): a successor accepts its predecessors' output as-is, so items already extracted by a listed version are not redone (used in `family`, §5).
- There is no template engine: the system prompt is the file verbatim; per-item content goes into the user message built by `userMessage(item, known)` (`src/prompt.ts:101-117`):
  ```
  Source: <source_id>
  [stream only] Source: live TV speech-to-text transcript. Capitalisation and names may be misspelt; quote the transcript exactly as written.
  [stream only] Each body line is one speaker turn, "[mm:ss Sn] text": Sn is an anonymous voice, not a name. "[mm:ss Sn = Name, role] text" is a voice the transcript itself has named. Quote from within one turn, without the bracket.
  Title: <title>
  Body: <body>

  Candidate entities:
  - <id> | <name> | <type>
  ...

  Already known (last 7 days):
  - <statement> ... | - none
  ```
- Enums (`src/prompt.ts:3-6`): `KINDS = announcement, metric, roadmap, opinion, fact`; `POLARITIES = bullish, bearish, neutral, none`; `ROLES = subject, mentioned`; `ATTRIBUTIONS = primary, reported`.
- Schema switches by version number (`schemaFor`, `src/prompt.ts:49-52`): `FIXED_SCHEMA_FROM = 5` (from v5 entity/speaker ids are free strings so the schema, and so the CLI prompt cache, is identical across calls; comment: per-item enum schemas cost ~60% of a v4 call), `ATTRIBUTION_FROM = 6`.
- `buildSchema(candidateIds?, attribution)` (`src/prompt.ts:61-99`): `{ signals: [ { quote: string minLength 1, statement: string maxLength 199, entities: [{ id, role }] minItems 1, speaker: id | null, kind, polarity, specific: bool, novel: bool, major: bool, attribution? } ] }`, all `additionalProperties: false`, every field required. `id` is `{type:'string', enum: candidateIds}` up to v4, `{type:'string'}` from v5.
- `keepCandidates(signals, ids)` (`src/prompt.ts:54-59`): drops entity ids not in the candidate list, nulls a non-candidate speaker, drops signals left with no entity. Applied to every version in `extractItem`.

#### What changed between prompt versions

| Prompt | Change (from `diff`) |
|---|---|
| extract v1 | Baseline: "one crypto news item … read by crypto traders"; "Not a signal" list (question/teaser, ad, background, vague price commentary, non-candidate entity); field definitions; major list. |
| extract v2 | Adds not-a-signal items: speculation by unnamed analysts; a stance/intention with no action, number or date. Statement must be supported by its own quote, no merging other sentences, never attribute to the publication ("according to The Block"). `metric` gains "a rally or drop". Major: follow-ups / new numbers / one more party are not major; `novel=false ⇒ major=false`. |
| extract v3 | The batch prompt (v2 reworded for "a batch of up to five news items", numbered `Item n`, one shared known list, one entry per item with its index; signals must not cross items). Used only by `src/batch.ts`. |
| extract v4 | v2 rescoped to "crypto and macro traders", item may be an official release or a live TV transcript window. Adds not-a-signal: administrative notices (contests, junior appointments, form changes, comment period extensions, routine publication notices). Adds an "Always a signal" list: notable on-chain movements; a named person's judgement (kind opinion, person as speaker); monetary policy decisions/minutes/top-official remarks; released economic figures with number; regulator/enforcement action; head of state on war/sanctions/tariffs/trade. |
| extract v5 | Only wording for the fixed schema: speaker is "the candidate id (exactly as listed)"; entities "copied exactly from the candidate list; any other id is discarded". |
| extract v6 (`prompts/extract/v6.md:34`) | Adds the `attribution` field: `primary` when the speaker (or, for an announcement, the subject entity) says it in their own voice (on air, quoted directly, own release/filing/statement); `reported` when someone relays another party's claim (anchor reading news, host summarising, article paraphrasing a report, another outlet). A news article stating an event on its own authority is `reported`. "Decide from the text alone." |
| roles v1→v2 | Founding counts as a current role; one role per organisation (most senior). |
| activities v1→v2 | Input is name + article intro (no one-line description); 1–3 tags of 1–3 words (was up to 3 of 1–4); lead with what it is known for now; no synonyms; explicit generic-tag ban list; example tags extended ("EV maker", "Derivatives regulator", "Jobs data", "GDP data", "Lending"). |

Key content of current v6 (`prompts/extract/v6.md`): a signal is "a checkable assertion … It must be possible for a later fact to contradict it" (l.3); statement under 200 chars, third person, supported by its quote (l.27); `specific` = number, date or concrete action (l.30); `novel` false when restating a known statement (l.31); `major` list: large hack/exploit, listing/delisting, ETF decision, regulator action against a named entity, large acquisition/fundraise, top-50 asset moving >10% in a day, protocol/chain outage (l.32); speaker null when the item reports on its own authority (l.33); quote "copied character for character … checked by exact match … shorter and exact beats longer and tidy" (l.36); "One item usually yields zero, one or two signals" (l.38); "An empty list is a good answer" (l.40).

---

### 3. Triage (`src/triage.ts`, applied in `src/poll.ts`)

Triage is pure regex over a gazetteer; no LLM.

- Aliases come from `entity_aliases (entity_id, alias, mode)`, loaded by `loadAliases` (`src/registry.ts:206-207`). `Mode = 'word_ci' | 'exact_cs'` (`src/registry.ts:6`).
- Alias generation for coins, `assetEntity` (`src/registry.ts:53-73`; `AMBIGUOUS` at `:20-40`, `EXTRA_ALIASES` at `:42-47`): the name (and `EXTRA_ALIASES`, e.g. `the-open-network: Toncoin, TON`, `polygon-ecosystem-token: Polygon, MATIC`) is added as `word_ci` if longer than 2 chars, unless the `AMBIGUOUS` table says `skip` (e.g. `one, sun, it, ai, gas, trump, pump, nvidia, spacex …`) or `exact_cs` (ordinary-word project names: `sky, render, gate, flare, jupiter, compound, optimism, avalanche, ton …`). The upper-cased symbol (>2 chars, not `skip`) is `exact_cs`; `$SYMBOL` (symbol >1 char) is always `exact_cs`. An existing `exact_cs` alias is never downgraded.
- `buildMatcher(rows)` (`src/triage.ts:15-36`): two passes, `word_ci` then `exact_cs`. Each pass groups rows by key (lower-cased for `word_ci`, verbatim for `exact_cs`) and compiles one alternation regex, longest alias first (`compile`, `src/triage.ts:9-13`):
  `(?<![\p{L}\p{N}_$])(?:alias1|alias2|…)(?![\p{L}\p{N}_])` with flags `gu` (+`i` for `word_ci`).
  The left boundary also excludes `$`, so `$TRUMP` never also yields bare `TRUMP`. For each match, every entity sharing that alias key is hit; the first alias that hits an entity is kept. Output: `Mention[] = { entity_id, alias }`, one per entity.
- `withPublisher(match, entity_id, source_id)` (`src/triage.ts:39-44`): for sources with `about` in `registry/sources.json` (e.g. `fed-press`/`fed-speeches → o:federal-reserve`, `ecb-press → o:ecb`, `boj`, `boe`, `bls-* → o:bls`, `bea`, `sec-press → o:sec`), the publisher is prepended with alias `source:<source_id>` unless already matched (`src/poll.ts:165`).
- Application (`insertItem`, `src/poll.ts:10-27`): matches `title + "\n" + body`; `items.triage = 'in'` if any mention else `'out'`; mentions go to `item_mentions (item_id, entity_id, alias)`. Stream windows go through the same `insertItem` (`src/poll.ts:117`).
- Candidate set per item for extraction: the item's `item_mentions` joined to `entities`, as `{id, name, type}` ordered by id (`pendingItems`, `src/extract.ts:172-177`). For stream items, `streamSpeakers` appends the registry people linked to the session's named voices (`src/extract.ts:201-207`).

---

### 4. Gate (`src/gate.ts`)

- **When it runs**: in `screen` (`src/extract.ts:250-256`) only when the `gate` lever is on (`FIBER_GATE`, default on) **and** the item's source has `sources.extract = 'gate'`. The column comes from migration 006 (`'always'` default, check `in ('always','gate')`) and `registry/sources.json` `extract` field (`src/registry.ts:166-190`). Gate sources today: `goldman-sachs-yt, bloomberg-economics, wsj-markets, marketwatch, nikkei-asia, businesswire, prnewswire, sec-form4, fed-speeches, ecb-press, boj, boe`. Every other source (crypto news, BLS/BEA/Fed press, SEC press/8-K, all streams, `coingecko-news`) is `always`.
- **Model**: `askGate` calls `run({ …, model: 'haiku', thinking: false })` with system prompt `prompts/gate/v1.md` (`src/gate.ts:30-36`). Version string `GATE_VERSION = 'gate-v1'`.
- **Input** (`gateMessage`, `src/gate.ts:19-27`): `Source`, `Title`, `Body` truncated to `BODY_CHARS = 1200` with `…`, and `Candidate entities: Name (type), …` (no ids).
- **Output schema** `GATE_SCHEMA` (`src/gate.ts:10-15`): `{ extract: boolean, reason: string maxLength 80 }`.
- **What it decides** (`prompts/gate/v1.md`): "does this item contain at least one specific, new, market-relevant claim about a candidate entity that a trader would want to know?" Yes for decisions/actions (rate decision, enforcement, filing, launch, listing, M&A, fundraise, hack, policy appointment), numbers (economic releases, price moves, flows, holdings, earnings), dated plans or named forecasts, official/executive statements. No only for routine administration, ads/teasers/headline-only, or a candidate appearing only in passing. "When unsure, answer yes."
- **Fail-open**: if output has no boolean `extract`, the gate returns `extract: true` with error `gate output has no extract boolean` (`src/gate.ts:34`). Comment: "the gate may only save calls, never lose an item."
- **Idempotent** (`gateItem`, `src/gate.ts:39-56`): reuses the latest error-free `llm_calls` row with `step='gate'`, `prompt_version='gate-v1'` for the item (returns `called: false`, `cost_usd: 0`); otherwise calls and inserts a row. An errored gate row is not reused, so the gate is re-asked next pass.
- **Effect**: a "no" returns `gate no: <reason>` from `screen` and the item is skipped; `pendingItems` also excludes items with an error-free gate row whose `output->>'extract' = 'false'` while the gate lever is on (`src/extract.ts:182-183`). Turning `FIBER_GATE=0` makes previously gated-out items eligible again.

---

### 5. Extract (`src/extract.ts`)

#### Entry points and flags

- CLI `fiber extract [--once] [--limit N] [--prompt vN] [--source ID]` (`src/cli.ts:326-333`). `--once` → `extractOnce(db, { limit, version, source })` then prints `report` (`src/cli.ts:253-259`: calls, errors, mean ms, ok/unverified/duplicate counts, usage incl. `cost_usd`, repeats skipped, gate yes/no/errors and gate cost). Without `--once` → `extractForever(db, { limit, version })` (`--source` is ignored there).
- `extractForever` (`src/extract.ts:311-320`): loop forever: `extractOnce` → `enrich(db)` (errors logged, not fatal) → `classifyOnce(db)` (non-backfill; errors logged) → sleep `30_000` ms.
- Levers (`src/extract.ts:211-225`): `LEVER_DEFAULTS = { dedup: true, gate: true, thinking: true, batch: false }`, read per pass by `leversFromEnv` from `FIBER_DEDUP`, `FIBER_GATE`, `FIBER_EXTRACT_THINKING`, `FIBER_BATCH`; unset → default, `'0'` → off, anything else → on. Comment: defaults are the levers that passed the eval bar (`eval/runs/report.json`).

#### Selection query (`pendingItems`, `src/extract.ts:170-190`)

```
items i join sources src join item_mentions m join entities e
where i.triage = 'in' and i.story_of is null and src.kind <> 'treasury'
  and no error-free extract llm_call for i in family(version)
  and count(extract llm_calls for i in family(version)) < 3        -- retry cap
  and not (gate lever and an error-free gate-v1 row says extract=false)
  and (source filter)
group by item; order by i.ingested_at, i.id; limit $limit
```
Returns `id, source_id, source_kind, policy (= src.extract), title, body, stream_session_id, candidates (json_agg {id,name,type} order by e.id)`.

`family(version) = [version, 'v3', ...SUCCEEDS[version]]` (`src/extract.ts:58`), so for v5: `v5, v3, v4`; for v6: `v6, v3, v5, v4`. A batch-extracted item counts as done for the single-item prompt and vice versa.

#### Screening (`screen`, `src/extract.ts:240-258`)

1. **Dedup** (lever `dedup`, RSS only): `sameStory` against `earlierStories` (`src/dedup.ts`): RSS items from **other** sources, ingested in the 48 h (`STORY_WINDOW_HOURS`) before this one, not themselves repeats, that already have any extract call, sharing an entity; title token-set Jaccard (`titleTokens` drops stopwords, `'s`, case) ≥ `STORY_THRESHOLD = 0.6`. A hit sets `items.story_of = <earlier id>` and skips (`repeat of <id12>`).
2. **Gate** (§4).

#### Windowing for stream items

Stream items are produced upstream by `windowStreams` (`src/poll.ts:99-126`): pending segments are cut by `closedWindows` into windows of `WINDOW_S = 90` s (override `FIBER_WINDOW_S`, must be ≥ 30, `src/poll.ts:93-97`); a window closes only once the stream clock passes `t0 + span` (or the session is final). Item id = `sha256("<session>:<floor(t0)>")`; title `"<Source Name> HH:MM-HH:MM UTC"`; body = `turnLines`: one line per speaker turn `[mm:ss Sn] text` timed from window start, consecutive same-speaker segments merged; no diarization → `[mm:ss] text` (`src/poll.ts:68-90`). Each item carries `stream_session_id`.

#### Per-item flow (`extractOnce` loop, `src/extract.ts:287-306`)

1. `screen` → skip logged as `-> skip, <reason>`.
2. If batching is on (`FIBER_BATCH`), the gate lever is on, the item's policy is `gate` and kind `rss`: queue it per `source_id`; flush at `BATCH_SIZE = 5` (`src/batch.ts:4`) and flush leftovers at the end of the pass (`src/extract.ts:294-307`).
3. Stream item: `streamSpeakers` (`src/extract.ts`) loads `stream_speakers` for the session and appends their linked registry persons to `item.candidates`.
4. `extractItem` (`src/extract.ts:77-91`):
   - `known = knownSignals(db, version, candidateIds)` (`src/extract.ts:60-71`): `ok` signals from the last 7 days whose call's `prompt_version ∈ family(version)` and that share an entity with the candidates; returns `{statement, quote, entities[]}`.
   - Body relabelled with named voices: `[01:02 S2] …` → `[01:02 S2 = Guy Johnson, Bloomberg anchor] …` (`relabel`, `src/speakers.ts:65-70`).
   - `input = userMessage({...item, body}, known statements)`.
   - `run({ system: prompt.body, schema: schemaFor(version, ids), user: input, thinking })` with model default `sonnet`, `thinking` from the lever (true → CLI/API default thinking; false → `MAX_THINKING_TOKENS=0` / `between_tools`).
   - `signals = keepCandidates(output.signals, ids)`; error if `meta.error` or output has no `signals` array (`structured_output has no signals array`).
   - `store(...)`.

#### Judging a returned signal (`judge`, `src/extract.ts:47-53`)

- `uniqueEntities`: one entry per entity id, `subject` wins over `mentioned` (`src/extract.ts:40-44`).
- `verified = isGrounded(quote, title, body)` (`src/extract.ts:27-30`): `normalize(quote)` non-empty and a substring of `normalize(title + " " + body)`. **Case-sensitive** substring.
- `normalize` (`src/extract.ts:17-25`), in order: `decodeEntities` (HTML named/numeric entities, `src/rss.ts:13-19`) → `.normalize('NFKC')` → `‘’‚‛′` → `'` → `“”„‟″` → `"` → `‐‑‒–—―` → `-` → collapse `\s+` to one space → trim.
  Consequence (tested, `test/extract.test.ts:21-25`): in a stream body the quote cannot span two turns because the next line's `[mm:ss Sn]` prefix sits between them.
- `status`: `unverified` if not grounded; else `duplicate` if `novel === false` **or** `isDuplicate` (shares an entity with a known signal and the lower-cased normalized statement **or** quote is equal, `src/extract.ts:34-38`); else `ok`. An `ok` signal is pushed into `known`, so a later signal in the same call restating it is a duplicate.

#### What gets written (`store`, `src/extract.ts:97-153`)

All in one transaction per call:
- One `llm_calls` row per item (`step='extract'`, `prompt_version`, `model`, `input`, `output` JSON, `error`, `duration_ms`, `usage` with each item's `share = 1/n` of tokens and `cost_usd`, plus `batch: n` when n > 1).
- Per signal, a `signals` row (`db/migrations/002_signals.sql:17-33` + later columns): `item_id, call_id, statement, kind, polarity, specific, novel, major, speaker_entity_id, quote, quote_verified, status, speaker_label, attribution`. All statuses are stored (not only `ok`).
  - Speaker: for RSS/coingecko, the model's `speaker` (already filtered to candidates). For **stream** items the model's speaker is ignored: `speaker_label = speakerFromQuote(body, quote)?.speaker` (the `Sn` of the turn containing the quote) and `speaker_entity_id` = the `entity_id` of that label in `stream_speakers`, or null (`src/extract.ts:122-123`).
  - `attribution`: `s.attribution ?? null` (only v6 produces it; migration 009 check `in ('primary','reported')`).
- `signal_entities (signal_id, entity_id, role)` via `unnest` (`src/extract.ts:131-134`).
- If any signal insert fails (a DB constraint the schema let through), the transaction rolls back to just the `llm_calls` rows re-inserted with `error = 'store failed: <msg>'` and all statuses cleared (`src/extract.ts:138-144`).

#### Batching (`src/batch.ts`, `extractBatch` `src/extract.ts:157-168`)

- Prompt `v3` (`BATCH_VERSION`), up to 5 gate-passed RSS items of one source.
- `batchMessage` (`src/batch.ts:29-43`): `Item n / Source / Title / Body / Candidate entities` per item, then one `Already known (last 7 days)` list.
- `buildBatchSchema` (`src/batch.ts:8-27`): `{ items: [{ index: integer enum [0..n-1], signals: <buildSchema(union of all items' candidate ids)> }] }`; enum-typed ids (v3 predates the fixed schema), no attribution.
- `routeBatch` (`src/batch.ts:47-61`): files each signal under its `index`, keeps only that item's own candidate ids, drops a signal with none left, nulls a foreign speaker. Grounding then runs against that item's own title/body in `store`.
- Known list comes from `knownSignals(db, EXTRACT_VERSION, union ids)`. No stream speakers in batches (RSS only).
- Tally splits the call's cost/time across items (`share = 1/n`, `src/extract.ts:283-286`).

#### Dedup/batching interplay

Dedup runs before the gate, the gate before batching; only items that pass both get queued. A repeat is recorded on the item (`story_of`), a gate decision in `llm_calls`, so neither is screened twice (`src/extract.ts:238-239`).

#### Failure handling

- `runClaude` retries once internally; a still-failing call is stored as an `llm_calls` row with `error` and no signals. `pendingItems` re-selects the item until it has 3 extract rows in the family (`src/extract.ts:180-181`).
- Gate failure → item passes.
- Store failure → calls kept with `store failed:` error, signals dropped.
- `extractForever` does not catch `extractOnce` errors (a thrown DB error ends the loop); enrich and classify errors are caught and logged.

---

### 6. Classify (`src/classify.ts`, `prompts/classify/v1.md`)

#### Fixed label list

- Macro markets, `MACRO_MARKETS` (`src/classify.ts:5-14`): `rates`, `inflation`, `equities`, `credit`, `usd`, `oil`, `labor`, `liquidity`.
- Sectors, `CATEGORY_IDS` (CoinGecko category ids, `src/classify.ts:17-24`): `cat:solana-ecosystem`, `cat:solana-meme-coins`, `cat:artificial-intelligence`, `cat:depin`, `cat:real-world-assets-rwa`, `cat:decentralized-finance-defi`.
- Coins: `coin:<coingecko_id>`, limited per signal to `bitcoin`, `solana` and the CoinGecko ids of the signal's own linked assets (`contextFor`, `src/classify.ts:256-259`; `buildTargets` sorts/dedups coins, `src/classify.ts:68-74`). The coin id is `entities.meta->>'coingecko_id'` or the suffix of a `cg:` entity id (`src/classify.ts:199`).
- `DIRECTIONS = up, down, neutral` (`src/classify.ts:26`).

#### Call

- Schema (`buildClassifySchema`, `src/classify.ts:76-96`): `{ markets: [{ target: enum <targets>, direction: enum DIRECTIONS }] }`.
- Message (`classifyMessage`, `src/classify.ts:98-112`): `Source: <id> (<kind>)`, `Statement`, `Quote` (or `(none)`), `Linked entities:` lines `- Name (type, role, id -> coin:<cg id>)`.
- Model `haiku` (overridable via `opts.model`), `thinking: false` (`src/classify.ts:150-156`).
- Prompt rules: tag only what the signal is directly about, usually 1–3 tags; never add BTC/SOL to a Fed remark unless named ("Downstream code maps macro topics to crypto proxies"); direction semantics per macro target (e.g. `rates up` = hawkish/higher rates, `usd up` = stronger USD); empty list over a stretched tag.
- `validateMarkets` (`src/classify.ts:116-132`) re-checks in code: target in allowed set, valid direction, first occurrence per target wins; a non-array → error `structured_output has no markets array`.

#### What is stored

In one transaction (`src/classify.ts:163-181`): an `llm_calls` row `step='classify'`, `prompt_version='v1'`, `output = { signal_id, markets | null }`. On success: delete the signal's `signal_markets` and its `signal_moves` (old moves would outlive their tags; the next moves pass reprices), then insert `signal_markets (signal_id, target, direction, prompt_version)` (`db/migrations/009_signal_markets.sql`, PK `(signal_id, target)`).

#### Selection and backfill (`pendingSignals`, `src/classify.ts:186-230`)

`status = 'ok'` signals (any source, including treasury signals, since it does not join `llm_calls`), not yet tagged at this version (no `signal_markets` row and no error-free `classify` call whose `output.signal_id` matches; this makes an empty result idempotent), fewer than 3 errored classify calls for that signal, optional source filter, newest first, `limit`. Without `--backfill` only signals whose `coalesce(published_at, created_at)` is within 24 hours; `--backfill` removes that window. CLI: `fiber classify [--backfill] [--source ID] [--limit N] [--prompt vN]` (`src/cli.ts:334-343`), printing classified/signals, tags, empty, errors, mean ms and cost.

---

### 7. Score, labels and the cost command

- **`fiber label [--prompt vN]`** (`src/cli.ts:151-197`): interactive TTY loop over unlabelled `ok` signals of the given prompt version (default `loadPrompt().version`, i.e. v5), newest first. Keys (`LABEL_KEYS`, `src/cli.ts:140-145`): `y` show, `n` hide, `m` show+major, `d` duplicate (hidden), `s` skip, `q`/Ctrl-C quit. Writes `labels (signal_id, show, major, duplicate)`.
- **`src/score.ts`**: `score(rows: {major, show, label_major, duplicate}[])` returns `precision = show / labelled`, `majorPrecision = (model major ∧ label major) / model major`, `majorRecall = same / label major`, `duplicateRate = duplicate / labelled`; `pct` renders `xx.x% (n/of)` or `- (0/0)`.
- **`fiber score`** (`scoreReport`, `src/cli.ts:199-223`): per extract `prompt_version`: calls, errors, mean ms of error-free calls, ok/unverified/duplicate shares, then the label metrics above for that version.
- **`fiber cost [--hours N]`** (`src/cli.ts:261-294`, default 24 h): per `(step, model)` over `llm_calls`: calls, errors, summed `usage.cost_usd`, fresh input / cache write / cache read / output tokens, mean in/out tokens per call; total; then items triaged in, repeat stories skipped (`story_of`), gate yes/no, ok signals (and major) and cost per ok signal.
- `fiber tail [--prompt vN] [--all]` shows signals of one version, marking `reported by` vs `said by` from `attribution` (`src/cli.ts:94-102`).

---

### 8. Speakers: who names a voice, and who links it to a person

The stream box owns "voice to name"; Fiber owns "name to person". Part 2, section 3.6 describes the split.

---

### 9. Eval harness (`src/eval.ts`, `eval/`)

#### Idea

Replay stored extraction inputs through a variant and score it against the stored **Sonnet v2** outputs (the reference), with human labels overriding stored flags. Every call is cached per variant and key in `eval/runs/<variant>.json`, so nothing is paid twice (`src/eval.ts:15-16`).

#### The set (`eval/set.json`, `selectSet` `src/eval.ts:53-82`)

- `fiber eval set [--append]`: items with an error-free `extract` call at `prompt_version='v2'` on a `%sonnet%` model, latest such call as `ref_call_id`, at most `PER_SOURCE = 8` per source, ordered by `sha256("<seed>:<item_id>")`, sources interleaved round-robin so any prefix is stratified. `--append` keeps prior items and appends. Streams: every started session with its `max(t1)` frozen as `until_t`.
- Current file: seed `fiber-eval-1`, created `2026-12-04T07:46:31Z`, **102 items** (94 rss, 8 stream). 8 each from `bea, bloomberg-live, boe, boj, coindesk, cointelegraph, decrypt, ecb-press, fed-press, fed-speeches, sec-press, theblock`; 1 each from `businesswire, goldman-sachs-yt, marketwatch, nikkei-asia, prnewswire, sec-form4`. Reference models: `claude-sonnet-4-6` ×81, `claude-sonnet-5-5` ×21. Three stream sessions (`until_t` 390 s, 491 s, 1739 s).
- `loadItems` (`src/eval.ts:101-127`): reference signals = the ref call's `ok` signals where `coalesce(labels.show, true)`, `major = coalesce(labels.major, signals.major)`; `candidates` and `known` are parsed back out of the stored input text (`parseInput`, `src/eval.ts:84-94`).
- `eval/seed-test.ts`: copies the newest triaged-in rss/stream items (default 40, ≤6 per source) with their mentions, entities and sources (policy from `sources.json`) from `DATABASE_URL` into `TEST_DATABASE_URL` (default `fiber_test`) after truncating it, so the full extract pipeline can be run end to end without touching the live DB. Tests use the same `fiber_test` DB.

#### Variants (`evalCommand`, `src/eval.ts:693-725`)

| Variant | What it runs |
|---|---|
| `v2`, `v2-nothink` | stored input through prompt v2 (`thinking` false for nothink) |
| `v2-cli`, `v4-cli`, `v5-cli`, `v6-cli` | stored input through prompt vN by whatever `claude` binary is on PATH (`runV2`, `src/eval.ts:206-215`) |
| `gate` | `askGate` on every set item; file name overridable with `FIBER_EVAL_GATE_RUN` (`src/eval.ts:23`) |
| `gate-unreferenced` | gate on up to 6 items per `gate` source not in the set; prints yes/NO lists for human review, no score (`src/eval.ts:226-244`) |
| `batch` | v3 batches of ≤5 gate-passed RSS items per source in ingestion order; known list = earliest-extracted item's (`src/eval.ts:259-270`) |
| `stream90`, `stream180` | re-window recorded sessions offline at 90/180 s, triage each window, extract with v2 (`src/eval.ts:276-314`) |
| `dedup [--t X]` | prints title-similarity histogram and how many recent items would be repeats |
| `report` | only rebuilds `eval/runs/report.json` |

Every non-`set`/`dedup` variant ends by printing the report table and writing `report.json`. `--n N` limits items. Batch/stream runs append `-nothink` to the file name when `FIBER_EXTRACT_THINKING=0`.

Safety: `BUDGET_USD = FIBER_EVAL_BUDGET_USD ?? 8`, stops at budget − $0.25 summed over all run files (`spent`, `src/eval.ts:154-162`); concurrency 3 (2 for batch/stream); a call error matching `AUTH_ERROR` (`subscription|unauthorized|401|403|not logged in|api key|authentication`) aborts and stores nothing for that job (`src/eval.ts:179-184`).

#### Metrics (`score`, `src/eval.ts:370-412`)

- `sameSignal(a, b)` (`src/eval.ts:348-350`): share an entity AND (quotes overlap: one normalized lower-cased string contains the other, or word-set Jaccard ≥ 0.5) OR statements overlap at ≥ 0.6.
- **item recall**: of items whose reference has ≥1 signal, the share where the variant produced ≥1 `ok` signal.
- **major kept**: reference major signals matched by a variant `ok` signal.
- **precision**: variant `ok` signals matching some reference signal.
- Also cost, `$/ok`, mean latency of error-free calls, token totals, lists of missed / dropped majors / unmatched.
- Shipping rule `passes` (`src/eval.ts:415-417`): item recall ≥ 95% of reference-positive items AND every reference major kept.
- Lever simulations (`plan`, `src/eval.ts:510-526`) don't call models: they combine the stored reference with cached `gate`/`batch` runs and the simulated dedup (`simulateStories`) to estimate what the live path would spend and keep.
- `sourceTable` (`src/eval.ts:630-689`) prints per-source yield over stored v2 calls and a daily cost projection at the last 24 h volume (cost per call taken from `LIVE_MODEL = 'claude-sonnet-4-6'` rows).

#### Run files (headline numbers, from jq over `eval/runs/*.json`)

| Run file | Keys | Calls | Errors | Cost $ | ok / unverified / dup | Notes |
|---|---|---|---|---|---|---|
| `v2.json` | 60 | 60 | 0 | 1.577 | 33 / 0 / 5 | sonnet-4-6, thinking |
| `v2-nothink.json` | 60 | 60 | 0 | 0.864 | 30 / 0 / 4 | sonnet-4-6, no thinking |
| `v2-cli.json` | 102 | 102 | 0 | 1.347 | 51 / 0 / 6 | sonnet-5-5 |
| `v4-cli.json` | 102 | 102 | 0 | 1.302 | 53 / 0 / 6 | sonnet-5-5 |
| `v5-cli.json` | 102 | 102 | 0 | 0.972 | 52 / 0 / 9 | sonnet-5-5 (fixed schema, cache reuse) |
| `v6-cli.json` | 102 | 102 | 0 | 1.140 | 53 / 0 / 10 | 101 sonnet-5-5 + 1 call recorded as haiku-5-5; attribution 28 primary / 35 reported |
| `gate.json` | 102 | 102 | 0 | 0.720 | n/a | haiku-4-5-20251001: 63 yes / 39 no |
| `gate-h55.json` | 102 | 102 | 0 | 0.055 | n/a | haiku-5-5 (alternate `FIBER_EVAL_GATE_RUN`): 91 yes / 11 no |
| `gate-unreferenced.json` | 11 | 11 | 0 | 0.066 | n/a | haiku-4-5: 7 yes / 4 no |
| `batch.json` | 59 | 59 (≈17 calls by share) | 0 | 1.459 | 51 / 1 / 3 | v3, sonnet-4-6 |
| `batch-union-known.json` | 59 | 59 | 5 | 1.281 | 25 / 1 / 24 | earlier batch variant (union of known lists); 5 errors `claude killed by SIGKILL after 120000 ms` |
| `stream90.json` | 8 windows | 8 | 0 | 0.408 | 11 / 1 / 0 | v2, sonnet-4-6 |
| `stream180.json` | 6 windows | 6 | 0 | 0.395 | 8 / 0 / 0 | v2, sonnet-4-6 |

`report.json` (total eval spend recorded: **$11.58**). Rows:

| Row | Items | Calls | Cost $ | $/ok | Mean s | Item recall | Major kept | Precision | Ships |
|---|---|---|---|---|---|---|---|---|---|
| v2 reference | 102 | 102 | 2.432 | 0.0363 | 15.7 | 58/58 | 2/2 | 67/67 | – |
| v2 ref (floor subset) | 60 | 60 | 1.462 | 0.0430 | 16.3 | 30/30 | 0/0 | 34/34 | – |
| v2 rerun (noise floor) | 60 | 60 | 1.577 | 0.0478 | 22.2 | 29/30 | 0/0 | 31/33 | – |
| v2 other CLI (sonnet-5-5) | 102 | 102 | 1.347 | 0.0264 | 2.5 | 45/58 | 2/2 | 45/51 | no |
| v4 other CLI | 102 | 102 | 1.302 | 0.0246 | 2.5 | 45/58 | 2/2 | 47/53 | no |
| v5 other CLI | 102 | 102 | 0.972 | 0.0187 | 2.3 | 44/58 | 2/2 | 45/52 | no |
| v6 other CLI | 102 | 102 | 1.140 | 0.0215 | 2.5 | 43/58 | 2/2 | 43/53 | no |
| v2 no thinking | 60 | 60 | 0.864 | 0.0288 | 8.4 | 25/30 | 0/0 | 29/30 | no |
| dedup | 102 | 102 | 2.432 | 0.0363 | 15.7 | 58/58 | 2/2 | 67/67 | yes |
| policy (gate on "gate" sources) | 102 | 116 | 2.353 | 0.0362 | 13.5 | 56/58 | 2/2 | 65/65 | yes |
| gate (every source) | 102 | 165 | 2.384 | 0.0468 | 9.9 | 44/58 | 2/2 | 51/51 | no |
| gate+dedup+policy | 102 | 116 | 2.353 | 0.0362 | 13.5 | 56/58 | 2/2 | 65/65 | yes |
| all combined (+ batch) | 102 | 108 | 2.236 | 0.0344 | 14.8 | 56/58 | 2/2 | 65/65 | yes |
| v2 ref (batch subset) | 59 | 59 | 1.483 | 0.0309 | 16.2 | 41/41 | 2/2 | 48/48 | – |
| batch | 59 | 17.0 | 1.459 | 0.0286 | 75.2 | 39/41 | 2/2 | 44/51 | yes |

Stream (report `stream`): 90 s windows: 29 windows over 0.73 h, 8 triaged in (11.0 calls/h), $0.408, 11 ok, $0.037/ok, mean 36 s, recalls 5/5 live reference signals, precision 5/11. 180 s: 16 windows, 6 in (8.2 calls/h), $0.395, 8 ok, $0.049/ok, mean 51 s, recalls 3/5, precision 3/8.

Projection (`report.projection`): before $17.25/day, after gate+dedup $16.60/day, with batching $16.84/day; gate $0.0071/call; batch $0.0247/item; pooled gate yes rate 37%.

Reading: dedup is free on this set (no repeats among set items); gating only `gate` sources keeps the bar (56/58 = 96.6%) while gating everything drops recall to 76%; turning thinking off fails recall (25/30); every "other CLI" (Sonnet 5.5) replay fails the 95% item-recall bar against the Sonnet 4.6 v2 reference (43–45/58) while being roughly 6× faster and cheaper per ok; batching passes but projects slightly more expensive per day than gate+dedup alone. The lever defaults (`dedup` on, `gate` on, `thinking` on, `batch` off) match these rows.

#### Tests touching this pipeline (`pnpm test` = `node --test --test-concurrency=1 'test/**/*.test.ts'`)

- `test/llm.test.ts`: child env drops `ANTHROPIC_API_KEY`; `thinking:false` sets `MAX_THINKING_TOKENS=0`; `buildRequest` shape and pinned ids, `between_tools` vs `disabled`; `parseResponse` cost math ($2 + $1 + $0.1 for 1M in / 100k out / 1M cache read on Sonnet); non-`end_turn` throws with meta; `apiSchema` strips `minLength/maxLength`, keeps `minItems: 1` and enums.
- `test/prompt.test.ts`: enum schema for v≤4, fixed schema from v5, stream transcript lines in the user message, `keepCandidates`, v6 requires `attribution`.
- `test/triage.test.ts`: symbol+name → one mention; ordinary words don't match; `$TRUMP` vs `Trump`; possessive surname; word boundaries; publisher injection.
- `test/extract.test.ts`: grounding with curly quotes, one changed word, HTML entity, cross-turn quote, empty quote; DB tests: ok/unverified/duplicate stored with entities; stream signal stores turn label and no model speaker; named turns give label + named person; v6 stores attribution and does not redo a v5-extracted item.
- `test/cost.test.ts`: title tokens/Jaccard, `sameStory`, lever env parsing, gate stored and respected, batch filing/grounding per item, gate failure lets item through, window span config.
- `test/classify.test.ts`: closed target enum, `validateMarkets` filtering, message content, loader, `classifyOnce` persistence/idempotence (including empty outputs), backfill and source filters.
- `test/score.test.ts`: ratios and `-` for 0/0.
- `test/speakers.test.ts`: `relabel`, `speakerFromQuote` (parity with web), `stripTitles`.

---

### Known gaps
1. **Default prompt is v5, not the latest v6.** `EXTRACT_VERSION = 'v5'` (`src/prompt.ts:26`); `attribution` (and the CLI `reported by` display) is only produced with `--prompt v6`. Because `SUCCEEDS.v6 = ['v5','v4']`, running v6 never re-extracts v5 items, so their `attribution` stays null. `fiber tail`/`label` default to v5. `extractForever` gets `--prompt` but not `--source`, so `--source` only works with `--once` (`src/cli.ts:330-331`).
2. **Batch path ignores the chosen prompt for known signals and schema.** `extractBatch` loads known signals with `EXTRACT_VERSION`, not the running prompt version (`src/extract.ts:161`), and v3 uses the old enum schema without `attribution`, so a `--prompt v6` pass with `FIBER_BATCH=1` stores batch signals without attribution.
3. **`childEnv` scrubbing is effectively dead in production.** `runAny` only takes the CLI path when `ANTHROPIC_API_KEY` is unset (`src/llm.ts:140-143`), so removing it from the child env only matters for direct callers of the CLI path (none).
4. **The two transports differ.** The CLI uses unpinned aliases `sonnet`/`haiku` and its own `total_cost_usd`; HTTP pins `claude-*-5-5` and prices locally. The CLI path keeps `minLength`/`maxLength` etc. that HTTP strips. The CLI `meta.model` heuristic (most output tokens) recorded one v6 eval call as `claude-haiku-5-5` (`eval/runs/v6-cli.json`), and it falls back to the alias `sonnet` when a call errors (5 rows in `batch-union-known.json`).
5. **Retry is blind.** `runClaude` retries once on any error, including auth errors and HTTP 4xx, with no backoff; the eval relies on its own `AUTH_ERROR` regex to stop.
6. **Case-sensitivity differs between grounding and speaker lookup.** `isGrounded` is case-sensitive; `speakerFromQuote` lowercases. `speakerFromQuote` folds only `‘’“”`, not the full `normalize` set (HTML entities, NFKC, dashes).
7. **The eval budget is already exceeded.** `spent()` sums all run files (including the orphan `batch-union-known.json`) to $11.58, above the default `FIBER_EVAL_BUDGET_USD=8` (stop at $7.75), so any new model-calling variant throws on its first job unless the env var is raised.
8. **Stale eval constants.** `LIVE_MODEL = 'claude-sonnet-4-6'` (`src/eval.ts:627`) is used for the daily projection while live extraction now runs Sonnet 5.5 (per commit bacd803 and the `v*-cli` runs). `runStream` always uses prompt v2 with the per-item enum schema (`src/eval.ts:308-310`). `-cli` replays feed v4/v5/v6 the stored **v2-era** inputs (no named turns, v2 known lists).
9. **Orphan run file.** `eval/runs/batch-union-known.json` is not produced by any current variant; its errors show the old 120 s timeout (now 240 s).
10. **Usage strings are out of date.** `evalCommand`'s unknown-variant error lists `set | dedup | v2 | gate | batch | stream90 | stream180 | report` (missing `v2-nothink`, `v*-cli`, `gate-unreferenced`); the CLI usage line shows only `eval <set | v2 | report>` (`src/cli.ts:394`).
11. **Batch passes the bar but is off by default.** The comment at `src/extract.ts:211-212` says the defaults are the levers that passed, yet `batch` ships "yes" in `report.json` and defaults to `false`. The projection (`after2` $16.84 > `after` $16.60) is the only numeric reason in the repo.
12. **Two migrations share number prefixes** (`005_*`, `006_*`, `009_*`, `010_*`, `011_*` pairs); `009_signal_attribution.sql` and `009_signal_markets.sql` are both part of this pipeline.
13. **Gate errors are retried indefinitely.** `gateItem` reuses only error-free rows and the gate fails open, so a persistently failing gate costs one extra call per pass per item until extraction succeeds (extraction itself is capped at 3).
14. **Prompt files read per call.** Gate, speakers, roles and activities `readFile` their prompt on every call, while extract/classify load once per pass. Gate and speakers have only `v1` and hard-code the path, so a `gate/v2.md` would need a code change.
15. **Classify also tags treasury signals.** `pendingSignals` does not join `llm_calls`, so `status='ok'` treasury signals (no extraction call) are classified too. This may be intended, but nothing in `classify.ts` says so.

## Part 4. Price moves after claims

This section covers how Fiber measures what a market did after a claim, and how it shows the result. The rules in README "Accuracy rules" (`README.md:64-74`) are the product contract. The code below implements them. Moves read "move after", never "caused", and the job never saves a move without a benchmark.

Files: `src/moves.ts` (the job), `src/move-math.ts` (pure window and target math), `src/move-prices.ts` (price series per source), `src/market-data.ts` (cached CoinGecko fetch), `src/coingecko-api.ts` (host and key), `src/solana-registry.ts` (pool pinning at seed time), and `web/lib/signal-moves.ts` with `web/components/MoveStrip.tsx` (read and render).

---

### 1. Data model

#### `signal_markets`: the classifier's tags (`db/migrations/009_signal_markets.sql`)

| column | type | notes |
|---|---|---|
| `signal_id` | bigint | FK `signals(id)` `on delete cascade` |
| `target` | text | a macro tag (`rates`, `usd`, ...), `cat:<coingecko-category-id>`, or `coin:<coingecko-id>` |
| `direction` | text | check `in ('up','down','neutral')` |
| `prompt_version` | text | classify prompt version that wrote the row |

- Primary key `(signal_id, target)`. Secondary index `signal_markets_target (target)` (`009_signal_markets.sql:6-9`).
- The allowed targets come from `buildTargets` (`src/classify.ts:68-74`): `MACRO_MARKETS` (`rates, inflation, equities, credit, usd, oil, labor, liquidity`, `src/classify.ts:5-14`), then `cat:` + each of `CATEGORY_IDS` (`solana-ecosystem, solana-meme-coins, artificial-intelligence, depin, real-world-assets-rwa, decentralized-finance-defi`, `src/classify.ts:17-24`), then `coin:<id>` for the coins passed in.
- A successful reclassification deletes the signal's `signal_markets` rows and its `signal_moves` rows in one transaction, then inserts the new tags (`src/classify.ts:170-179`). The comment says: "Moves priced for the old tags would outlive them; the next moves pass reprices the current ones." (`src/classify.ts:171`)

#### `signal_moves`: one measured move (`db/migrations/010_signal_moves.sql`, `013_move_via_and_stream_indexes.sql`)

| column | type | constraint / meaning |
|---|---|---|
| `signal_id` | bigint | FK `signals(id)` `on delete cascade` |
| `target` | text | `coin:<id>` or `cat:<id>`. Never a macro tag: macros are expanded to proxies first |
| `"window"` | text | check `in ('15m','1h','24h','7d')` |
| `start_price` | double | check `> 0`. For a category it holds the market cap, not a price |
| `end_price` | double | check `> 0` |
| `pct_move` | double | `(end - start) / start * 100` |
| `benchmark` | text | CoinGecko id of the benchmark: `bitcoin`, `ethereum` or `solana` |
| `benchmark_pct` | double | the benchmark's % move over the same window |
| `data_source` | text | check `= 'coins' or like 'onchain:%'`. `onchain:<pool address>` when the target was priced from a pinned Solana pool, otherwise `coins` |
| `via` | text, nullable | added in 013. The macro tags this proxy move stands for, joined with `", "` (e.g. `"rates, usd"`). `null` when the claim names the target itself (`013_move_via_and_stream_indexes.sql:1-2`) |

- Primary key `(signal_id, target, "window")` (`010_signal_moves.sql:11`). At most one move per target per window per claim. The job inserts with `on conflict ... do nothing` (`src/moves.ts:133`), so a saved number never changes.
- How `via` is computed (`src/moves.ts:127-135`): every target keeps an `Origin { linked, tags, macro }` (`src/moves.ts:16-31`). `linked` means an asset entity linked to the signal produced it. `tags` holds the `signal_markets` targets that expanded to it. `macro` holds those tags that differ from the target, which are the macro tags. The move is "direct" if `linked || tags.length > macro.length`, meaning the target was linked or tagged by name. A direct move gets `via = null`. Otherwise `via = macro.join(', ')`.

#### `coingecko_cache` (`010_signal_moves.sql:14-18`, `012_cache_fetched_at.sql`)

`cache_key text primary key, payload jsonb not null, fetched_at timestamptz not null default now()`. Index `coingecko_cache_fetched_at (fetched_at)` exists because "computeMoves prunes old cache rows and reads category snapshots by fetch time" (`012_cache_fetched_at.sql:1-2`). The table holds two kinds of row:
1. HTTP response caches, keyed by request path.
2. Category snapshots, keyed `/coins/categories:<epoch-ms floored to 15 min>` (see §3).

#### Other indexes (013)

- `stream_segments_windowed on stream_segments (session_id, t0) where windowed`
- `items_stream_session_published on items (stream_session_id, published_at) where stream_session_id is not null`

Both serve `loadSignals`, which rebuilds each stream claim's timed segments and finds the next item in the session (`013_move_via_and_stream_indexes.sql:4-6`, `src/moves.ts:43-54`).

#### Migration 014

`014_drop_midnight_feed_moves.sql` deletes saved moves for `rss`/`coingecko` items whose `published_at` is exactly 00:00:00 UTC. This mirrors the midnight rule in `claimTime` (§4).

---

### 2. How targets are chosen

#### Inputs per signal (`loadSignals`, `src/moves.ts:34-65`)

- `linked`: `'coin:' || meta->>'coingecko_id'` for every `asset` entity linked through `signal_entities`, in any role, whose entity has a `coingecko_id` (`src/moves.ts:37-41`).
- `tags`: every `signal_markets.target` for the signal (`src/moves.ts:42`).
- `saved`: the `(target, window)` pairs already in `signal_moves` (`src/moves.ts:55-56`).
- Filters: `s.status = 'ok'`, `i.published_at is not null`, `src.kind <> 'treasury'`, and, unless `--backfill`, `published_at > now - RETENTION_DAYS (8) days` (`src/moves.ts:59-60`, `src/move-math.ts:55`). Signals are ordered newest first.

#### `moveTargets` (`src/move-math.ts:76-80`)

Each input string maps as follows:
- A macro tag found in `macroProxies` becomes its proxy list.
- Anything that matches `^(coin|cat):[a-z0-9_-]+$` stays as it is.
- Anything else is dropped. The test drops `'bad'` (`test/signal-moves.test.ts:46-47`).

The result is deduplicated with a `Set`, keeping first-seen order. `origins()` applies `moveTargets` to the linked coins first, then to each tag on its own, so it can record which tag produced which target (`src/moves.ts:19-31`).

#### Macro proxy table (`src/move-math.ts:65-74`), reproduced in full

| macro tag | proxies |
|---|---|
| `rates` | `coin:bitcoin`, `coin:solana`, `cat:solana-ecosystem` |
| `usd` | `coin:bitcoin`, `coin:solana`, `cat:solana-ecosystem` |
| `liquidity` | `coin:bitcoin`, `coin:solana`, `cat:solana-ecosystem` |
| `inflation` | `coin:bitcoin`, `coin:solana`, `cat:solana-ecosystem` |
| `equities` | `coin:bitcoin`, `coin:solana` |
| `credit` | `coin:bitcoin` |
| `labor` | `coin:bitcoin` |
| `oil` | `coin:bitcoin` |

The AI does not choose these proxies. They are a fixed code table (README `:74`, test `test/signal-moves.test.ts:45-50`).

#### Sector categories

A `cat:<id>` tag measures that CoinGecko category's total market cap (§3). Only categories in `CATEGORY_IDS` are ever snapshotted (`src/move-prices.ts:76`). A `cat:` target outside that list passes the regex but never has data.

#### Pricing route and benchmark per target

`src/moves.ts:100-111` picks the price source:
- `cat:*` → `categoryMove`.
- A coin whose asset entity has a `solana_pool` and a mint → `poolMove(pool, mint)`. For `coin:solana` the mint is forced to `SOL_MINT` (`So111...112`, `src/solana-registry.ts:5`).
- Any other coin → `coinMove` (CoinGecko aggregated price). The comment reads: "Without a pinned pool, a Solana token falls back to CoinGecko's aggregated price (benchmark BTC)." (`src/moves.ts:103`)

`benchmarkFor(target, hasSolanaMint)` (`src/move-math.ts:104-107`) is called with `hasSolanaMint = !!mint`, and `mint` is non-null only when a pool is pinned (`src/moves.ts:105,114`):

| target | benchmark |
|---|---|
| any `cat:*` | `solana` |
| a coin priced from a pinned pool, other than `coin:solana` | `solana` |
| `coin:bitcoin` | `ethereum` |
| everything else, including `coin:solana` with or without a pool | `bitcoin` |

How the benchmark is priced (`src/moves.ts:115-123`): when the benchmark is `solana` and the SOL asset has a pinned pool, the job first tries `poolMove(solPool, SOL_MINT)`. If that gives `null` or fails, it falls back to `coinMove('solana')`. Any other benchmark uses `coinMove(benchmarkId)`. The result is memoized per `(signal, window)` in a `benchmarks` map, so a `null` benchmark is not retried for other targets in the same window. If the benchmark is `null`, the target's move is not saved (`src/moves.ts:125`).

#### Pool pinning, at seed time (`src/solana-registry.ts`)

Pools are pinned by `fiber seed`, not by the moves job. `fetchSolanaAssets` (`:66-100`) works as follows:
1. Takes the top 250 `solana-ecosystem` coins by market cap. Only page 1 is fetched, a deliberate "ponytail" limit (`:33-48`). Native SOL is added if missing.
2. Reads Solana mints from `/coins/list?include_platform=true`, cached for 24 h.
3. Keeps pools that are already pinned.
4. Looks up the rest with two concurrent workers.

`findPool` (`:50-64`) queries `/onchain/networks/solana/tokens/{mint}/pools`, cached for 24 h, and ignores 404s. For SOL it queries both the SOL and USDC mints. `selectSolanaPool` (`:12-31`) keeps pools whose other side is USDC or SOL and whose `reserve_in_usd` is finite and above 0. It picks the highest liquidity, with ties broken by the lower address. `seed` stores the results as `meta.platforms.solana` and `meta.solana_pool` (`src/registry.ts:159-163`), which the moves job reads at `src/moves.ts:70-74`.

---

### 3. Price sources

All HTTP goes through `cachedMarketData(db, path, ttl, cacheKey = path)` (`src/market-data.ts:14-40`).

- **Cache hit:** returns the row if `cache_key = path and fetched_at >= Date.now() - ttl`.
- **Fetch:** `fetch(cgUrl(path))` with `cgHeaders()` and a 30 s `AbortSignal.timeout`. On success it upserts `(cache_key, payload)` and bumps `fetched_at`.
- **Retries:** up to 4 attempts (`attempt` 0..3), only on 429 or 5xx. The wait is `Retry-After` seconds if present, else 60 s for a 429, else `1000 * 2^attempt` ms (1 s, 2 s, 4 s).
- **Failure:** any other status, or the last attempt, throws `CoinGeckoError(status, path)`.
- **Host and key:** `cgUrl` and `cgHeaders` (`src/coingecko-api.ts:3-17`) use `pro-api.coingecko.com/api/v3` with `x-cg-pro-api-key` by default. With `COINGECKO_API_PLAN=demo` they use `api.coingecko.com/api/v3` with `x-cg-demo-api-key`. `cgHeaders` throws if `COINGECKO_API_KEY` is unset. GeckoTerminal onchain data uses the same CoinGecko host under `/onchain/...`.

#### 3a. CoinGecko aggregated price: `coinMove` (`src/move-prices.ts:33-52`)

The path is `/coins/{id}/market_chart/range?vs_currency=usd&from=<s>&to=<s>`. It is parsed by `parseCoinPrices`, which takes `prices[][0]` as ms and `[1]` as the price, and drops non-finite values and prices ≤ 0 (`:11-23`).

- **Short windows (`end - start <= 1h`, i.e. 15m and 1h):**
  - CoinGecko's auto granularity returns 5-minute samples only for a range inside the last day.
  - If `now - start >= 24h - 15min`, the function returns `null` with no fetch (`:38`).
  - Otherwise `to = floor(now, 5min)` and the job fetches `from = to - 24h + 10min` to `to` with a TTL of 1 minute (`:39-40`). That is one rolling day-long request per coin, keyed by the 5-minute bucket.
  - The result goes to `priceMove(..., step = 5min)`.
- **Long windows (24h, 7d):**
  - For each edge `at`, the job fetches the UTC day around it: `from = floor(at, 1d) - 1h`, `to = min(floor(at,1d) + 1d, floor(now, 1h))` (`:44-50`). That is about 25 h, which CoinGecko serves hourly.
  - TTL is `CACHE_HISTORY` (3650 days) if `to < now - 2d`, otherwise 5 minutes.
  - The start-day and end-day series are concatenated and passed to `priceMove(..., step = 1h)`.

#### 3b. Onchain pool candles: `poolMove` (`src/move-prices.ts:54-69`)

The path is `/onchain/networks/solana/pools/{pool}/ohlcv/{unit}?currency=usd&token=<mint>&before_timestamp=<s>&limit=30`.

- Only the `minute` and `hour` units are used. The `day` unit is never requested.
- `parseCandles` (`:25-28`) reads `data.attributes.ohlcv_list`. The point time is `open_ts * 1000 + period`, so a candle is dated by its close, and the price is the close (column 4). The test checks this with `test/fixtures/coingecko-solana-ohlcv.json`, a real 3-candle sample (`test/signal-moves.test.ts:65-74`).
- For each edge, `to = min(floor(at, bucket) + bucket, floor(now, period))`, with `before_timestamp = seconds(to) - 1` and `limit=30`:
  - `minute`: period 1 min, bucket 15 min. The 30 one-minute candles end at the close of the 15-minute bucket that holds `at`.
  - `hour`: period 1 h, bucket 1 day. The 30 hourly candles end at the next UTC midnight after `at`.
- TTL is `CACHE_HISTORY` if `to < now - 2h`, otherwise 1 minute.
- Windows ≤ 1 h use minute candles with `step = 5min`. Note that 5 minutes is passed, not 1 minute (§4). Windows > 1 h use hourly candles with `step = 1h`.

#### 3c. Category market-cap snapshots (`src/move-prices.ts:71-97`)

CoinGecko's `/coins/categories` returns only current values. Fiber therefore builds its own history.

- `captureCategories(db, now)` runs on every pass:
  - It builds `key = '/coins/categories:' + floor(now, 15min)`. If that row exists it returns, so there is at most one snapshot per 15-minute bucket.
  - Otherwise it calls `cachedMarketData('/coins/categories', ttl = 5 min)`. The full payload is cached under that plain key.
  - It keeps only the `CATEGORY_IDS` rows and inserts them under the bucket key. `fetched_at` defaults to the DB's `now()`.
- `categoryMove(db, category, start, end)`:
  - Selects snapshot rows `like '/coins/categories:%'` whose `fetched_at` is within ±30 min (`2 * SNAPSHOT`) of `start` or of `end`.
  - From each row it builds points `{ at: Date.parse(updated_at), price: market_cap }`. The time comes from the payload's `updated_at`, not from `fetched_at` (comment `:88`).
  - Calls `priceMove(points, start, end, step = 15min)`.
- With no earlier snapshot there is no "before", so sector moves need `moves --watch` to have been running at claim time (README `:34`).

#### Resolution summary

| target type | ≤ 1 h windows | > 1 h windows |
|---|---|---|
| CoinGecko coin (no pool) | 5-min samples, only if `now - start < 23h45m` | hourly (day-range fetch) |
| Pinned Solana pool | 1-min candles, treated as step 5 min | 1-h candles |
| Category | 15-min snapshots: 15m rejected, 1h allowed | 15-min snapshots |

---

### 4. Window math

#### Windows per signal kind (`src/move-math.ts:4-9,57-63`)

- Durations: `15m` = 15 min, `1h` = 60 min, `24h`, `7d`.
- `stream` → `['15m', '1h', '24h']`.
- `rss` and `coingecko` (feed items) → `['1h', '24h', '7d']`.
- Any other kind → none.

#### Claim time: `claimTime` (`src/move-math.ts:17-47`)

- **Feeds (`rss`, `coingecko`):** `published_at`. If `published_at % 86_400_000 === 0` (exactly 00:00:00.000 UTC) the claim gets `null`, so no move. The comment explains: "almost always a date without a time; measuring from midnight would put hours of unrelated movement inside the window" (`:20-22`). Test: `test/signal-moves.test.ts:15`.
- **Streams:**
  1. Parse body lines `[HH:MM:SS Sn] text` or `[MM:SS] text` (regex `:12`) into turns at `published + offset`.
  2. Normalize text: lowercase, curly quotes made straight, whitespace collapsed (`:11`).
  3. The normalized quote must occur exactly once in the joined body. Otherwise the result is `null`.
  4. If stored ASR `segments` rebuild the joined body exactly, use them for finer timestamps. Otherwise use the turns (`:39-40`).
  5. Return the `at` of the unit whose text starts exactly at the quote's first index. A quote that starts mid-unit gives `null` (test `:19`, `'fees are down'` → `null`).
- `loadSignals` builds stream segments as `started_at + t0` for `windowed` segments between this item's offset and the next item's offset in the same session (`src/moves.ts:43-54`).
- Any other kind → `null`.

#### Settle rule (`src/move-math.ts:52`)

`settle(w) = min(1h, duration(w) / 6) + 5 min`. A window is processed only when `end + settle(w) <= now` (`:62`).

| window | duration/6 | settle | earliest pass after claim |
|---|---|---|---|
| 15m | 2.5 min | 7.5 min | 22.5 min |
| 1h | 10 min | 15 min | 1 h 15 min |
| 24h | 4 h → capped at 1 h | 65 min | 25 h 05 min |
| 7d | 28 h → capped at 1 h | 65 min | 7 d 1 h 05 min |

Comment (`:49-51`): the window is final only once the nearest sample after its end could have arrived. That is the edge tolerance, capped at the coarsest series Fiber reads (hourly), plus 5 minutes of data latency. `RETENTION_DAYS = 8` keeps a claim in the job long enough for the 7d window to settle. A test checks the 7d window has settled at 8 d − 6 h (`test/signal-moves.test.ts:39-41`).

#### `priceMove(points, start, end, step)` (`src/move-math.ts:82-102`)

1. **Coarse-series rejection:** if `step > (end - start) / 2`, return `null`. A step equal to half the window is still allowed.
2. **Edge tolerance:** `tolerance = min(step, (end - start) / 6)`.
3. Each edge takes the nearest point with `price > 0`, a finite price, and `|at - edge| <= tolerance` (`priceAt`, `:82-89`). On a tie, the first point found wins.
4. Return `null` if either edge is missing or if `first.at >= last.at`.
5. `pct = (last - first) / first * 100`. The result is `{ startPrice, endPrice, pct }`, or `null` if `pct` is not finite.

Effective tolerances:

| source / window | step | tolerance |
|---|---|---|
| coin or pool, 15m | 5 min | 2.5 min |
| coin or pool, 1h | 5 min | 5 min |
| coin or pool, 24h / 7d | 1 h | 1 h |
| category, 15m | 15 min | rejected (15 > 7.5) |
| category, 1h | 15 min | 10 min |
| category, 24h / 7d | 15 min | 15 min |

The tests pin these cases (`test/signal-moves.test.ts:52-63,99-106`):
- A 5-minute series reaches the edges of a 15-minute window with samples at ±2 min.
- A 20-minute step on a 15-minute window gives `null`.
- A sample 2 min before `start` with a 1-minute step is out of tolerance.
- An hourly series cannot measure `+1h`.

#### Worked example

**Setup:** an RSS item published 2026-12-03 14:07:00 UTC is tagged `rates ▼` and linked to no asset.
- Targets: `coin:bitcoin`, `coin:solana`, `cat:solana-ecosystem`, all `via "rates"`.
- Benchmarks: BTC → `ethereum`, SOL → `bitcoin` (with or without a SOL pool), category → `solana`.
- Feed windows: 1h, 24h, 7d.

**1h window** (start 14:07, end 15:07):
- Eligible when `now >= 15:07 + 15 min = 15:22`.
- Say the pass runs at `now = 15:23`. Then `now - start` = 1 h 16 min, under 23 h 45 min, so the 5-minute path applies.
- `to = floor(15:23, 5min) = 15:20`, `from = 15:20 − 24 h + 10 min = 2026-12-02 15:30`.
- Step 5 min, so tolerance `min(5, 60/6 = 10) = 5` min. The start sample must fall within [14:02, 14:12] and the end sample within [15:02, 15:12].
- With BTC at 14:05:10 = 90,000 and at 15:09:40 = 90,900, the move is +1.00%. ETH over the same window is the benchmark.
- For `cat:solana-ecosystem`, snapshots with `fetched_at` in [13:37, 14:37] and [14:37, 15:37] are read. With step 15 min the tolerance is `min(15, 10) = 10` min, so it needs `updated_at` within [13:57, 14:17] and [14:57, 15:17].

**24h window** (end 2026-12-04 14:07):
- Eligible from 15:12 on 12-04.
- Start-day fetch: 12-02 23:00 → 12-04 00:00.
- End-day fetch: 12-03 23:00 → `min(12-05 00:00, floor(now, 1h))`.
- Step 1 h, tolerance `min(1h, 4h) = 1h`. A sample within ±1 h of each edge is accepted, so up to 1 h of the measured move can sit outside the window.

**7d window:** end 12-10 14:07. Eligible from 12-10 15:12, and the claim stays in the job until 12-11 14:07 (8 days).

---

### 5. The moves job

#### CLI (`src/cli.ts:384-392`)

`fiber moves [--backfill] [--watch]` runs `computeMoves(db, Date.now(), backfill)` and logs `moves: <saved> saved across <n> signals with targets`.
- Without `--watch` it runs once.
- With `--watch` it loops forever with a 5-minute sleep between the end of one pass and the start of the next (`setTimeout(r, 5 * 60_000)`).

#### `--backfill`

This flag only removes the 8-day age filter on `loadSignals` (`src/moves.ts:60`). Window eligibility, the 5-minute-data cutoff and cache pruning all behave the same. As a result, a backfill of old claims yields:
- 24h and 7d coin moves;
- pool moves for any window, if GeckoTerminal still serves those candles;
- category moves only where snapshots survive pruning, which is under 8 days.

README `:28` describes it as "price the move after each claim, from CoinGecko only".

#### A pass of `computeMoves` (`src/moves.ts:67-142`)

1. Delete `coingecko_cache` rows with `fetched_at < now − 8 days` (`:69`). This removes HTTP caches and category snapshots alike.
2. Load asset entities `{coin, mint, pool}` (`:70-74`).
3. Load signals and compute `origins` (`:75`).
4. Run `captureCategories(db, now)`. Errors are logged as `moves: categories: ...` and do not stop the pass (`:77`). With `--watch` every 5 minutes and a 15-minute bucket key, this gives roughly one snapshot per 15 minutes.
5. For each signal with a non-null `claimTime` and at least one origin, for each settled window, for each target not yet in `saved`:
   - price the target (§2 route), then the benchmark;
   - insert only if `origin.linked` is true, or some of `origin.tags` is still in `signal_markets` (`:129-133`). This guards against a classify run that replaced the tags while prices loaded.
6. Return `{ signals: <count with ≥1 origin>, saved: <rows inserted> }`.

#### Idempotency

- Already-saved `(target, window)` pairs are skipped before any fetch (`:99`).
- The insert uses `on conflict (signal_id, target, "window") do nothing`.
- Running a pass twice saves 0 the second time (`test/moves-job.test.ts:41-42`).
- Saved values are never updated. They change only when classify deletes them (§1), and the next pass re-measures.

#### API errors (`observed`, `src/moves.ts:80-91`)

- Each load runs under a key: the target string, `pool:<addr>` for the SOL benchmark pool, or `coin:<benchmark>`.
- If a load throws, the error is logged as `moves: <key>: <message>`, except a `CoinGeckoError` with status 404, which stays silent. The key is then added to a per-pass `unavailable` set.
- That key returns `null` for the rest of the pass, across all signals and windows, and is retried on the next pass ("One bad series must not stop the pass").
- A load that returns `null` because there is not enough data is not marked unavailable.
- Transient 429 and 5xx responses are first retried inside `cachedMarketData` (§3).

#### Test scenario (`test/moves-job.test.ts`)

1. An RSS claim at 2025-01-02 10:00Z is linked to `cg:solana`, with `now` at 11:15. Primed caches give BTC 100→110, SOL 50→110 and ETH 200→110.
2. With only the linked SOL, the pass saves 1 row: `coin:solana` 1h +120%, benchmark bitcoin +10%.
3. After adding the tag `rates` and two category snapshots (1000→1200), the pass saves 2 more:
   - `cat:solana-ecosystem` +20%, benchmark solana +120%, `data_source 'coins'`, `via 'rates'`;
   - `coin:bitcoin` +10%, benchmark ethereum −45%, `via 'rates'`.
4. `coin:solana` keeps `via null`, because it is linked.
5. A stream claim timed through segments at `started_at + 2s` (= 10:00:00) saves only its 1h window. The 15m window has no sample within 2.5 min of 10:15.

---

### 6. How the web reads and renders moves

- `withMarkets` (`web/lib/queries.ts:17-21`) loads `getSignalMarkets(ids)` and `getSignalMoves(ids)` in parallel for each page of cards and for signal detail (`:395`).
- `getSignalMarkets` (`web/lib/markets.ts:5-20`) returns `{target, direction}` per signal, ordered by target.
- `getSignalMoves` (`web/lib/signal-moves.ts:15-38`) reads `signal_moves`:
  - `label` = target entity's `meta.symbol`, else `e.name`, else `initcap(replace(<id>, '-', ' '))`. Categories always use the fallback, e.g. `Solana Ecosystem`. The entity join is `e.id = 'cg:' || <coin id>`, and only for `coin:` targets.
  - `benchmarkLabel` = benchmark entity's `meta.symbol` or `name`, else `BTC`/`SOL`/`ETH`, else the raw id.
  - It also returns `pctMove`, `benchmarkPct`, `via` and `window`. It does not read `start_price`, `end_price` or `data_source`.
  - Rows are ordered by signal, target, then window in 15m, 1h, 24h, 7d order.
- `MarketTags` (`web/components/MarketTags.tsx:49-60`) renders the tags under the heading "Fiber classification", with the tooltip "Fiber's automated market classification (not fact)" and ▲/▼/● direction marks.
- `MoveStrip` (`web/components/MoveStrip.tsx:10-33`) sits under the tags on each card (`web/components/SignalCard.tsx:121-122`) and renders nothing when there are no moves:
  - Heading: "Market move after this claim", with the link "Data: CoinGecko".
  - One chip per move: `<label>` plus `" market cap"` for `cat:`, then `via <tags>` (faint) if set, then `+<window>`, then the % move, then `<benchmarkLabel> <benchmark %>`.
  - Percentages use `Intl.NumberFormat('en', {style:'percent', maximumFractionDigits: 2, signDisplay: 'exceptZero'})` on `value / 100`. Positive values are colored `text-bull` and negative values `text-bear`.

---

### Known gaps
1. **`unavailable` keys are per target, not per window or signal** (`src/moves.ts:81-90`). One thrown fetch, such as a 30 s timeout, a 404, or a payload without an array, blanks that target for every other signal and window in the pass. The target and benchmark share a namespace (`coin:bitcoin`), so a BTC failure as a target also removes it as a benchmark.
2. **No fallback from a pool to CoinGecko for targets.** A pinned-pool coin that gets `null` or an error from `poolMove` gets no move in that pass. Only the SOL benchmark falls back from pool to `coinMove` (`src/moves.ts:116-122`).
3. **`data_source` describes the target only.** Whether the benchmark came from the SOL pool or from CoinGecko's aggregated price is not recorded. Category moves are stored as `data_source = 'coins'` although they are market caps (`test/moves-job.test.ts:55-56`).
4. **`start_price` and `end_price` hold the market cap for `cat:` targets.** The web never shows them.
5. **Pool windows ≤ 1 h fetch 1-minute candles but pass `step = 5min`** (`src/move-prices.ts:66`). The tolerance is therefore 2.5 min for 15m and 5 min for 1h, not 1 min.
6. **The `day` OHLCV unit is never used.** 24h and 7d pool moves use hourly candles. README `:69` says pool tokens "get every window" with "minute candles", which holds only for windows of 1 h or less.
7. **TTL and pruning use different clocks.** `cachedMarketData` checks TTL against `Date.now()` (`src/market-data.ts:17`). Pruning and window math use the `now` argument. `fetched_at` for snapshots is the DB's `now()`.
8. **`CACHE_HISTORY` (3650 days) is capped by pruning.** Every cache row older than 8 days by `fetched_at` is deleted on each pass, so the long TTL never applies past 8 days. This includes category snapshots, so backfilled sector moves older than about 8 days are impossible.
9. **Short CoinGecko windows refetch a full day per coin about every 5 minutes.** The cache key embeds `to = floor(now, 5min)`, so the 1-minute TTL rarely hits (`src/move-prices.ts:39-40`).
10. **A coin `1h` move exists only if the pass runs before `start + 23h45m`.** If the job is down longer than that, feed 1h and stream 15m/1h coin moves are lost for good. Pool moves are not affected.
11. **On a reclassify, every move for the signal is deleted** (`src/classify.ts:172`), including moves for linked assets that do not depend on tags. The next pass re-measures them, but only within the 23h45m limit for short coin windows.
12. **A `null` benchmark is memoized per signal and window**, so the remaining targets in that window are skipped for the pass (`src/moves.ts:115-125`).
13. **Category snapshots exist only while `moves` runs.** The bucket guard (`:74`) means at most one snapshot per 15-minute bucket. With a 5-minute `--watch` sleep plus pass time, a bucket can be missed. `categoryMove` filters by `fetched_at` ±30 min, then measures by the payload's `updated_at`.
14. **The `cat:` regex admits categories outside `CATEGORY_IDS`.** They are never snapshotted and silently yield nothing.
15. **"Data: CoinGecko" appears on every strip**, including onchain-pool moves (GeckoTerminal data served through CoinGecko's `/onchain` API).
16. **`benchmarkFor`'s parameter is named `hasSolanaMint`** but is passed `!!mint`, which is non-null only when a pool is pinned (`src/moves.ts:105,114`). A Solana token with a mint but no pool is benchmarked against BTC, as the comment at `:103` says.
17. **The fixture benchmark in `moves-job.test.ts` is unrealistic:** ETH 200→110 (−45%). It is harmless.
18. **Migration numbers are duplicated:** `009_signal_attribution.sql` and `009_signal_markets.sql`, and `010_source_polled.sql` and `010_signal_moves.sql`. Ordering depends on the migrate runner's sort.

## Part 5. The web app

The web app is a read-mostly Next.js front end over the same Postgres database the `fiber` CLI writes. It has one write path, `POST /api/labels`, which stores a human label for a signal. It never calls CoinGecko or the LLM. Market moves, market tags and treasury splits are all read from tables that the backend fills.

All paths below are relative to `web/`.

### 1. Stack, versions, port, env, rendering

**Versions** (`package.json:11-25`, all pinned exactly):

| Package | Version |
|---|---|
| next | 16.5.0 (`package.json:12`; `node_modules/next/package.json` agrees) |
| react / react-dom | 19.3.1 |
| pg | 8.23.1 |
| server-only | 0.0.1 |
| tailwindcss / @tailwindcss/postcss | 4.3.5 |
| typescript | 5.9.3 |
| @types/node | 26.6.11 |

`AGENTS.md` is the block that `next dev` writes. It warns that this Next.js version differs from training data and points to `node_modules/next/dist/docs/`. In practice the code uses the async request APIs: `params` and `searchParams` arrive as Promises and are awaited (`app/page.tsx:16-17`, `app/companies/[id]/page.tsx:11-17`), and `connection()` comes from `next/server` (`app/layout.tsx:4,23`).

**Scripts** (`package.json:5-10`): `next dev -p 3100`, `next build`, `next start -p 3100`, and `node --test 'lib/**/*.test.ts'`. The tests run as raw TypeScript under Node's test runner, with no bundler. That is why lib files import each other with `.ts` extensions (`lib/filters.ts:1-2`) and why `tsconfig.json` sets `allowImportingTsExtensions`. `tsconfig.json` maps `@/*` to `./*`. The repo README runs the app with `pnpm web` at http://localhost:3100 (`../README.md:29`).

**Env loading.** `next.config.ts:5` runs `process.loadEnvFile("../.env")` when that file exists, so one repo-root `.env` serves both the CLI and the web app. The comment there says `web/.env` files still override it. The path is relative to the process cwd, so the app must be started from `web/`. Env vars the web code reads:
- `DATABASE_URL`, which falls back to `postgres://localhost:5432/fiber` (`lib/db.ts:7`).
- `NODE_ENV`, which controls pool caching (`lib/db.ts:9`).

**DB access** (`lib/db.ts`): one `pg.Pool` with `max: 5`. Outside production the pool is cached on `globalThis.fiberPool` so dev hot reloads reuse it. `next.config.ts:8` lists `pg` in `serverExternalPackages`. Every DB module begins with `import "server-only"` (`lib/queries.ts:1`, `lib/markets.ts:1`, `lib/signal-moves.ts:1`, `lib/status.ts:1`, `lib/treasury.ts:1`). There is no ORM; all SQL is hand-written with positional parameters.

**Other config** (`next.config.ts`):
- `turbopack.root = process.cwd()` (line 10), because `web/` has its own lockfile beside the backend's.
- `next/image` proxies and caches remote images rather than hotlinking them, because Wikimedia throttles a page full of direct requests. Allowed hosts are `commons.wikimedia.org/wiki/Special:FilePath/**`, `coin-images.coingecko.com` and `www.google.com/s2/favicons`, with `minimumCacheTTL` set to 7 days (lines 13-20).

**Rendering model.** Every page and every route handler exports `dynamic = "force-dynamic"`:
- Pages: `app/page.tsx:9`, `companies/page.tsx:4`, `companies/[id]/page.tsx:9`, `people/page.tsx:4`, `people/[id]/page.tsx:8`, `signals/[id]/page.tsx:9`, `status/page.tsx:6`, `treasuries/page.tsx:4`.
- Routes: `api/labels/route.ts:4`, `api/signals/route.ts:5`, `api/signals/stream/route.ts:5`, `api/streams/route.ts:3`.

The root layout also calls `await connection()` before it reads the label count, "so the label counter is read per request, never baked into a prerendered page" (`app/layout.tsx:22-24`). There is no `revalidate`, no `unstable_cache` or `"use cache"`, and no fetch caching. The speech health check reads Postgres, not the GPU host (`lib/status.ts:96-106`).

Pages are async server components that query Postgres directly. Client components (`"use client"`) handle interactivity:
- `Avatar`, `FilterBar`, `LabelCount`, `LiveFeed`, `LiveHero`, `Nav`, `SignalCard` and `ThemeToggle`.
- `SignalFeed`, `Panels`, `EntityCard`, `EntityHeader`, `MarketTags`, `MoveStrip`, `Roles` and `TreasurySplit` are server components with no directive.
- `Evidence` has no directive but only client components render it.

**Layout** (`app/layout.tsx`):
- Loads the Schibsted Grotesk font through `next/font/google` as CSS variable `--font-schibsted` (line 11). Metadata is title "Fiber" and description "Market intelligence terminal" (lines 13-16).
- Injects an inline pre-paint script that copies `localStorage.theme` into `document.documentElement.dataset.theme` (lines 19, 28).
- Renders a sticky header with the "Fiber" wordmark, `<Nav/>`, `<LabelCount initial={labelled}/>` and `<ThemeToggle/>` (lines 31-42).
- Content sits in `max-w-[1352px]`. The footer credits CoinGecko and says "Moves are what the market did after a claim, not what the claim caused." (lines 44-50).

`Nav` (`components/Nav.tsx:6-12`) links to Monitor `/`, Companies `/companies`, Treasuries `/treasuries`, People `/people` and Status `/status`. A link is active when `path === "/"` for the root, otherwise when `path.startsWith(href)`.

### 2. Route map

#### Pages

| URL | File | Params | Queries | Renders |
|---|---|---|---|---|
| `/` (Monitor) | `app/page.tsx` | Filter params (§4); one of `entity`, `speaker`, `voice` (first non-empty wins, `:13,20`); `window` ∈ {1,7,30}, default 7 (`:22`) | In parallel: `liveStreams()`, `panels(filter, scope, w)`, `getEntity(pick)` for the chip name (skipped for `voice`), `getMarketTallies()` (`:24-29`). Inside `SignalFeed`: `maxSignalId()` then `listSignals()` | `LiveHero` (only when there are streams, `:45`); heading "What was said"; `MarketTallyBar`; `SignalFeed` with `Panels` and an "About"/"Said by" pick chip with a × clear link as children (`:49-75`) |
| `/companies` | `app/companies/page.tsx` | none | `listEntities(["org","asset"])` (`:7`) | Heading "Company Feed", grid of `EntityCard` |
| `/companies/[id]` | `app/companies/[id]/page.tsx` | `id` (URL-decoded, `:17`); filter params | `getEntity(id)`; 404 when missing or a person (`:19`); `getTreasurySplits(id)`; `SignalFeed` with scope `{entity: id}` (`:25`) | `EntityHeader`, `TreasurySplit` (renders nothing without splits), `SignalFeed` |
| `/people` | `app/people/page.tsx` | none | `listEntities(["person"])` | Heading "Power Entities", grid of `EntityCard` |
| `/people/[id]` | `app/people/[id]/page.tsx` | `id`; `tab` = `said` (default) or `about` (`:26`); filter params | `getEntity(id)`; 404 unless the entity is a person (`:23`); `SignalFeed` with scope `{speaker: id}` on the Said tab, `{entity: id}` on About (`:52`) | `EntityHeader`, Said/About tab links that keep the filter params (`:32-49`), `SignalFeed` with `keep={{tab}}` |
| `/signals/[id]` | `app/signals/[id]/page.tsx` | `id` (must be a safe integer, `:15-16`) | `getSignal(id)` | Left column: `SignalCard detailed`, then an Article/Broadcast box (title links to `watch.href` or the article URL; source; published and ingested times in UTC; link; excerpt), then "N more claims from this article/broadcast" as `SignalCard`s. Right aside "In this claim": each tagged entity with `Avatar`, up to 2 `Roles`, and "Subject"/"Mentioned" (`:67-80`) |
| `/status` | `app/status/page.tsx` | none | `sourceStatus()`, `streamSessions()`, `speechHealth()`, `llmCost(24)` (`:37`) | See §6 |
| `/videos` | `app/videos/page.tsx` | `q`, `transcribed`, `show` | `listVideos()` | Video cards; admin add form. See Part 2 §3.7 |
| `/videos/[id]` | `app/videos/[id]/page.tsx` | `tab` | `getVideo()`, `videoSegments()`, `speakersFor()`, `videoClaimTimes()`, `claimsByIds()` | Player, transcript, speakers, claims |
| `/treasuries` | `app/treasuries/page.tsx` | none | `listTreasuries()` (coin `solana`) | See §6 |

#### API routes

| Method + URL | File | Input | Does |
|---|---|---|---|
| `GET /api/signals` | `app/api/signals/route.ts` | Filter params, scope params `entity`/`speaker`/`voice` (`lib/scope.ts`), `cursor` | `Response.json(listSignals(parseFilter(p), scopeFrom(p), p.get("cursor")))`. Returns one page of 50 `SignalView`s. `LiveFeed` calls it for "Load more". |
| `GET /api/signals/stream` | `app/api/signals/stream/route.ts` | Filter and scope params, `after`, header `Last-Event-ID` | Server-Sent Events (§7) |
| `GET /api/streams` | `app/api/streams/route.ts` | none | `Response.json(liveStreams())`. `LiveHero` polls it every 5 s. |
| `POST /api/labels` | `app/api/labels/route.ts` | JSON `{signalId, key}` | Writes one `labels` row (§5) |
| `GET /api/videos` | `app/api/videos/route.ts` | none | `{runs}`: the video runs the status page shows (`listRuns`, Part 2 section 3.7) |
| `POST /api/videos` | `app/api/videos/route.ts` | JSON `{url, images?}`, admin cookie | Queues a YouTube link for the stream box (`videoAdd` in `lib/admin.ts`, `addRun`). 401 without the cookie, 400 "not a YouTube video URL" |
| `POST /api/videos/[id]/cancel` | `app/api/videos/[id]/cancel/route.ts` | admin cookie | Cancels a waiting or running video run; 404 when none is waiting |

### 3. `lib/queries.ts`

`PAGE_SIZE = 50` (`:14`).

**Shared CTEs, `VISIBLE`** (`:25-37`). Every signal query is built on two CTEs:
- `extracted`: `signals s join items i` that keeps only signals whose `call_id` is null or equals the item's **latest successful** `llm_calls` row with `step = 'extract'` (ordered by `created_at desc, id desc`). This way a new prompt version takes over item by item while older extractions stay in the table for evals. It also computes `at = coalesce(i.published_at, s.created_at)`, the display time.
- `visible`: `extracted where status = 'ok'`.

**`SIGNAL_COLUMNS`** (`:58-83`) is the select list and FROM clause for a card. It reads from `extracted v` with these joins:
- `items i`
- `sources src`
- `left join entities sp` on `v.speaker_entity_id` (the registry speaker)
- `left join stream_speakers ss` on `(i.stream_session_id, v.speaker_label)` (a named stream voice)
- `left join labels l`

It also builds these values:
- `label`: a JSON object, or null when no label exists.
- `repeats`: `json_agg` of `items` where `story_of = v.item_id`, ordered by `ingested_at`.
- `body`: only for stream sources.
- `entities`: `signal_entities ⨝ entities ⟕ entity_profiles`, ordered by `se.role desc, e.name`, with image, headline and roles.
- `speaker_images`: `json_object_agg` of `entity_profiles.image_url` for the speaker and voice entity ids.

**`signalWhere(f, scope, params)`** (`:99-118`) builds the WHERE clause:
- The base condition is `v.status = 'ok'`, or `true` when `f.all` is set.
- `kind` adds `v.kind = $n`. `major` adds `v.major`.
- `source` adds `i.source_id = any($n::text[])`. The ids come from `groupSources()` (`:89-94`), which reads `select id, kind, about from sources` and buckets each row with `sourceGroup()` on every call.
- `unlabelled` adds `l.signal_id is null`.
- `q` runs `ilike` against `v.statement`, `v.quote`, `sp.name`, `ss.name`, or any tagged entity name (EXISTS subquery). `likePattern` escapes `\ % _` (`:96`).
- Scope `entity` adds an EXISTS on `signal_entities`. Scope `speaker` adds `(v.speaker_entity_id = $id or ss.entity_id = $id)`. Scope `voice` adds `ss.name = $n`.

**`toView(row)`** (`:150-208`) maps a row to a `SignalView`. §5 covers the speaker resolution. It sets `cursor = "${at::text}|${id}"`, `alsoReportedBy` from `repeats`, and empty `markets` and `moves`.

**`withMarkets(views)`** (`:17-21`) fills `markets` with `getSignalMarkets(ids)` and `moves` with `getSignalMoves(ids)`, two queries per page, run in parallel.

| Function | Tables | Filter | Order / page |
|---|---|---|---|
| `getMarketTallies(hours=24, limit=16)` `:40-56` | `signal_markets ⨝ visible` | `v.at > now() - hours` (page filters ignored) | Grouped by `target` with `up`/`down`/`neutral`/`total` counts; `order by total desc, target`, `limit 16` |
| `listSignals(f, scope, cursor)` `:219-231` | SIGNAL_COLUMNS set | `signalWhere` plus keyset `(v.at, v.id) < ($at::timestamptz, $id::bigint)` from `parseCursor` (`:210-216`, splits on the last `\|`) | `order by v.at desc, v.id desc limit 50`, then `withMarkets` |
| `signalsAfter(afterId, f, scope)` `:233-243` | same | `signalWhere` plus `v.id > afterId` | `order by v.id asc limit 50`, then `withMarkets` (SSE) |
| `maxSignalId()` `:245-248` | `signals` | none, not visibility-aware | `max(id)` |
| `liveStreams()` `:260-271` | `stream_sessions`, `stream_segments` | `distinct on (video_id)` newest session per video, so two sources that resolve to one broadcast show once; `last_segment_at` = max segment `created_at` | `order by status='live' desc, created_at desc`. Returns every `live` or `starting` session; if there is none, returns only the most recent session so the hero keeps its place |
| `snapshot(session)` `:273-299` | `stream_speakers`, `stream_segments` | Last 120 segments by id, re-sorted ascending | `mergeTurns` with speaker names, `.slice(-8)` turns; `voices` keyed by label; `state` from `liveState` |
| `listEntities(types)` `:302-352` | `visible`, `signal_entities`, `entities`, `entity_profiles` (where `source <> 'none'`) | `hits` = UNION ALL of (speaker_entity_id, said=true) and (signal_entities, said=false); `e.type = any($1)` | `total`/`said`/`about` as `count(distinct)`; `latest` = first statement ordered by `said desc, at desc, id desc`, so a said statement wins over a newer mention; `order by last_at desc, e.name`; no limit |
| `getEntity(id)` `:356-375` | `entities`, `entity_aliases` (count), `entity_profiles` (`row_to_json`, `source <> 'none'`) | `id = $1` | Returns `xHandle` from `meta.x_handle` |
| `getSignal(id)` `:378-410` | SIGNAL_COLUMNS from `extracted` (no status filter), then `items` (published/ingested/body), then siblings | Siblings: same `item_id`, `id <> $2`, `status = 'ok'` | Siblings `order by v.major desc, v.id`; all go through `withMarkets`. `excerpt` is the item body **only for `rss` sources**: stream bodies are whole transcripts and treasury bodies repeat the quote (`:405-406`) |
| `panels(f, scope, days)` `:416-445` | `extracted`, `items`, `entities`, `stream_speakers`, `labels`, `signal_entities` | `signalWhere` plus `v.at > now() - days` | Unbounded. Rows go to `buildPanels`, where the speaker is the registry `speaker` if present, otherwise the `voice` name |
| `labelCount()` `:447-450` | `labels` | none | `count(*)` |
| `saveLabel(signalId, label)` `:454-463` | `labels` | `insert ... select id ... from signals where id = $1 on conflict (signal_id) do update ... labeled_at = now()` | Returns null when the signal does not exist; otherwise the stored label plus a fresh `labelCount()` |

`PANEL_WINDOWS = [1, 7, 30]` (`:412`).

**Helper modules:**

`lib/markets.ts:5-20`, `getSignalMarkets(ids)`: `select signal_id, target, direction from signal_markets where signal_id = any($1::bigint[]) order by signal_id, target`, grouped by signal.

`lib/signal-moves.ts:15-38`, `getSignalMoves(ids)`: reads `signal_moves m` and returns, per signal, `{target, window, label, pctMove, benchmarkPct, benchmarkLabel, via}`.
- Ordered by signal, target, then window position in `['15m','1h','24h','7d']`.
- `label` is the first non-null of: `entities.meta->>'symbol'`, then `entities.name` (joined only for `coin:` targets via `'cg:' || slug`), then `initcap` of the slug with dashes replaced by spaces.
- `benchmarkLabel` follows the same pattern for `'cg:' || m.benchmark`, with hard-coded BTC/SOL/ETH and finally the raw benchmark as fallbacks.
- `via` holds the macro tags a proxy move stands for, and is null when the claim names the target directly (`:11-12`).

`lib/panels.ts`, `buildPanels(signals)`: pure function, unit-tested in `panels.test.ts`.
- TOPICS are entities, skipping the speaker's own entity. Each row carries `count` and a bullish/bearish/neutral split (any polarity besides bullish and bearish, including `none`, counts as neutral, `:19-24`) plus the top 3 speaker names.
- SPEAKERS are keyed `param:value`, where `param` is `speaker` (registry id) or `voice` (stream name). Each row has the same split plus the top 3 topic names.
- Both lists sort by count desc, then name, and are cut to 8 rows (`ROWS = 8`, `TOP = 3`, `:16-17`).

### 4. Feed filtering

**`lib/filters.ts`.** The `Filter` type is `{kind, major, source, all, unlabelled, q}` (`:5`). `parseFilter` accepts `URLSearchParams` or a Next `searchParams` record and takes the first value of any array (`:9-24`).

| URL param | Values | Effect (`signalWhere`) | UI control (`components/FilterBar.tsx`) |
|---|---|---|---|
| `q` | Trimmed, max 200 chars; empty becomes null (`:15`) | `ilike` on statement, quote, speaker name, voice name, entity names | Search form (`:62-92`); "Clear" link when set; `/` focuses the box from anywhere outside a text field (`useSlashFocus`, `:33-45`) |
| `kind` | `announcement`, `metric`, `roadmap`, `opinion`, `fact` (`lib/types.ts:6`); anything else becomes null | `v.kind = ` | Chips from `KIND_CHIPS`: Everything / Announcements / Numbers / Roadmap / Opinions / Facts (`filters.ts:37-44`) |
| `major` | `1` | `v.major` | "Major only" checkbox |
| `source` | `crypto`, `macro`, `live`, `treasury`; legacy `news`/`rss` map to `crypto` and `stream` maps to `live` (`lib/sources.ts:23-27`) | `i.source_id = any(group ids)` | "Source" chips: All / News / Macro & regulators / Live / Treasury (`SOURCE_GROUP_LABEL`, `sources.ts:6-11`) |
| `all` | `1` | Drops `status = 'ok'`, so unverified and duplicate signals appear (still only from the latest extraction) | "Include unverified and duplicates" checkbox |
| `unlabelled` | `1` | `l.signal_id is null` | "Unlabelled only" checkbox |

`filterParams(f)` writes a Filter back in a fixed order: q, kind, major, source, all, unlabelled (`:26-35`). A test checks that this round-trips (`format.test.ts:133-137`).

**Source groups** (`lib/sources.ts:15-20`): `stream` sources go to `live`, `treasury` sources to `treasury`, `rss` sources with an `about` entity (publishers such as central banks, regulators and statistics agencies) to `macro`, and everything else to `crypto`. `sources.test.ts` checks every row in `registry/sources.json` against an expected grouping. For example, `wsj-markets`, `bloomberg-economics` and `sec-8k` land in crypto, and `sec-press` lands in macro.

**Scope** (`lib/scope.ts`): `scopeFrom(p)` returns `{entity, speaker, voice}` straight from query params. The API routes use it. Pages build the scope themselves: home from its single pick, companies from `{entity: id}`, people from the tab.

**FilterBar mechanics:**
- Chips are `<Link scroll={false}>`. Checkboxes and search call `router.push(href, {scroll: false})`.
- `keep` carries page-level params through filter changes: `tab` on people pages, and the panel pick plus `window` on home (`app/page.tsx:39-41`, `FilterBar.tsx:47-57`).
- The search input is keyed on `filter.q`, so it resets when the URL changes (`:73`).

**Panels as filters** (`components/Panels.tsx`, `app/page.tsx:31-57`):
- Each TOPICS row links to `?entity=<id>`. Each SPEAKERS row links to `?speaker=<id>` or `?voice=<name>`.
- Clicking the active row clears the pick (`on ? null : ...`, `:55-56`).
- Window links 24 h / 7 d / 30 d set `window`; 7 is the default and is left out of the URL (`:34`).
- Each row shows ▲bullish ▼bearish ●neutral counts, the total, a stacked polarity bar, and "Speakers:" or "Topics:" with the top 3.

### 5. Signal card anatomy (`components/SignalCard.tsx`)

`SignalCard` is a client component. It renders an `<article tabIndex=0>` with `data-signal` and `data-status` attributes (`:61-68`). The `fresh` prop adds the `.flash` class, a 2.4 s background fade defined in `globals.css:103-114`. When `status !== "ok"`, the body renders at `opacity-60` (`:23,69`).

**Speaker line (header, `:70-94`).** `toView` resolves the speaker (`lib/queries.ts:156-180`):
- **Stream source.** `speakerFromQuote(body, quote)` (`lib/format.ts:131-147`) finds the transcript line `[mm:ss S2] text` that contains the quote. Matching is case-, whitespace- and curly-quote-insensitive and falls back to the first 8 words. The result is a diarization label and an offset in seconds. `streamSpeaker()` (`format.ts:111-123`) then prefers the named voice from `stream_speakers` (name, with role as the detail line), then the registry speaker entity, then the label shown as "Source · S2" with detail "Live stream" and `said: false`. `watch = {href: withStart(url, streamStart(url) + offset), clock: formatClock(...)}`, where `t=` in the YouTube URL is rewritten.
- **Non-stream source with a registry speaker.** Name, detail `"<Person|Organization|Asset> · <source name>"`, `said: true`.
- **Otherwise.** Falls back to the `subject` entity (`said: false`), or else to the source name with detail "News".
- `image` comes from `speaker_images`, else the matching tagged entity's image. `evidence` (the transcript line a voice was named from) is set only for stream voices.

What the header renders:
- `Avatar`: a circle for people and a white rounded tile for logos. It falls back to initials when the image is missing or fails, including the case where it failed before hydration (`Avatar.tsx:27-30`).
- A prefix "said by" or "reported by" when `speaker.said` and `attribution` are both set (`:58`).
- The name, linked to `/people/...` or `/companies/...` according to the id prefix (`idType`: `p:` person, `cg:` asset, otherwise org; `format.ts:62-64`).
- An `Evidence` "i" tooltip ("Named from the transcript: «line»", plus the role).
- The detail line and a relative time (`formatAgo`, with `suppressHydrationWarning`).

With `detailed` (the claim page), the evidence is spelled out in a box instead of a tooltip (`:96-100`).

**Body.**
- Status tag "UNVERIFIED" (with "quote not found in source") or "DUPLICATE" (`:102-107`).
- The statement, linked to `/signals/<id>` (`:109-111`).
- The quote as a `<blockquote>` in curly quotes (`:113-119`).
- `MarketTags` (`components/MarketTags.tsx:49-77`): a "Fiber classification" row of chips with ▲ up (bull color), ▼ down (bear color) or ● neutral, plus the target. `formatMarketTarget` uses fixed labels for macro and `cat:` targets (Rates, Inflation, ..., DeFi) and otherwise strips `coin:`/`cat:` and title-cases the slug (`:16-47`). The tooltip says "(not fact)".
- `MoveStrip` (`components/MoveStrip.tsx`): "Market move after this claim", "Data: CoinGecko", and one pill per (target, window). Each pill shows the label (plus "market cap" for `cat:` targets), "via X" for proxy moves, `+15m/+1h/+24h/+7d`, the percentage colored bull or bear with sign (`Intl` percent, max 2 decimals, `signDisplay: exceptZero`), and the benchmark label with its percentage.

**Footer** (`:124-161`):
- Kind dot and label, colored with `var(--kind-<kind>)`.
- A MAJOR badge.
- A Primary or Reported attribution badge, with a tooltip.
- ▲ Bullish or ▼ Bearish. Neutral and none show nothing.
- Entity pills linking to entity pages.
- On the right: "Watch at mm:ss" for streams, or "Source: Title" for non-stream sources.
- "Also reported by: ..." links from `items.story_of` repeats (`:163-175`).

**Role chips** (`components/Roles.tsx`) show current jobs as "Title · Org" chips. They fall back to one line (the headline, or the entity type label) when no roles are known. The card itself does not render roles. They appear in `EntityCard` (first 2), `EntityHeader` (all), and the aside on the signal page (first 2).

**Labels.**
- Four buttons, from `LABEL_BUTTONS` (`lib/labels.ts:12-17`): ✓ Show (`y`), ✗ Hide (`n`), ★ Major (`m`), ⧉ Duplicate (`d`).
- `LABEL_KEYS` maps each key to a `{show, major, duplicate}` row, the same rows `fiber label` writes (`labels.ts:5-10`): y → show; n → hide; m → show + major; d → duplicate (not shown).
- `labelKey()` maps a stored row back to its key, with priority duplicate, then hide, then major or show (`:19-24`).
- Pressing y/n/m/d while the card is focused also saves, unless a modifier key is held or the focus is in an input (`SignalCard.tsx:48-56`).
- `save()` is optimistic. It sets the label locally, then POSTs `{"signalId": id, "key": "m"}` with `content-type: application/json`. On success it adopts the returned label and fires `window` event `fiber:labels` with the new total. On failure it reverts and shows "Label not saved" (`:25-46`). A status line reads "Labelled" or "Unlabelled".
- `LabelCount` in the header listens for `fiber:labels` and shows "N labelled". The number turns bull-colored at the goal of 50 (`components/LabelCount.tsx:6-19`).

**`POST /api/labels`** (`app/api/labels/route.ts`):
1. Responds 403 when an `Origin` header is present and its host differs from `Host`, or when the Origin is malformed. A request with no Origin is allowed (`:8-15,18`).
2. Responds 415 unless the content-type starts with `application/json` (`:19`). JSON-only means a cross-site form cannot post here without a CORS preflight.
3. Responds 400 when the body is not JSON, or when `parseLabelRequest` rejects it. `signalId` must be a positive safe integer and a JSON number, not a string. `key` must be an own key of `LABEL_KEYS`, which rejects `toString` (`lib/labels.ts:27-33`, tested in `labels.test.ts:19-27`).
4. Calls `saveLabel` and responds 404 `no signal N` when the signal does not exist. Otherwise it returns `{signalId, label, total}`.

### 6. Entity pages, treasuries, status

**Lists (`/people`, `/companies`).** `EntityCard` (`components/EntityCard.tsx`) shows the avatar, name, up to 2 role chips (else the headline or type), and the relative time of the latest hit. People get "Said N" (accent-colored when nonzero) and "About N" chips. Companies and assets get "N signals". The card ends with the latest statement, prefixed "Said:" or "Mentioned:" for people. Entities without a visible signal do not appear.

**Entity header** (`components/EntityHeader.tsx`):
- A 64 px avatar, the name, and role chips (fallback: the profile headline or the type).
- An `@x_handle` link to x.com and the website host.
- A collapsible `<details>` "More about X ▾" holding the headline (when roles exist), the summary, and "Read more on Wikipedia/CoinGecko" (`:37-50`).

**Person page.** The Said tab scopes to `speaker = id`, which matches registry speakers and stream voices linked to that entity. The About tab scopes to entity tags.

**Company page.** Scope is `entity = id`, plus `TreasurySplit`.

**Treasuries (`/treasuries`, `lib/treasury.ts:35-54`).** Data comes only from cached tables that `fiber treasury backfill` fills ("never calls CoinGecko", `:4`).
- `latest` = `distinct on (treasury_id)` the newest `treasury_balances` row for `coin_id = 'solana'`, with `reports` = row count per treasury.
- `px` = the newest `pool_candles` close for the pool named by `(select pool from treasury_splits where coin_id = $1 limit 1)`.
- Rows are ordered by `balance desc`.
- Columns: Company (linked to `/companies/<entity_id>` when the treasury maps to an entity), Reported SOL, As of (`balance_date`, linked to `source_url`), Last change (`net_change`, colored, with sign "+" or "−"), Value at last close (`balance * close` through `formatUsd` with the leading "+" stripped), and Reports.
- The page shows "No treasury data yet. Run `fiber treasury backfill`." when empty.

**TreasurySplit math** (`components/TreasurySplit.tsx`, data from `getTreasurySplits`, `lib/treasury.ts:56-67`):
- One row per interval between consecutive reported balances in `treasury_splits` for treasuries whose `treasury_balances.entity_id` is this company, ordered by `start_date`. The UI reverses them so the newest is first (`:37`).
- `units_effect_usd`, `price_effect_usd` and `total_usd` are **precomputed by the backend**; the component does no decomposition math itself. Per the code comments (`:3-4`, `:33-34`), the units effect is SOL added or removed valued at the end close, and the price effect is the price move applied to the starting SOL, and "they add up to the change in value". In other words: Δunits × end_price + start_units × (end_price − start_price) = end_units × end_price − start_units × start_price.
- The UI computes `delta = end_units − start_units` for the "SOL added"/"SOL removed" label.
- Bar scale: `max` = the largest |effect| across all priced intervals. Each bar has width `|value| / max × 50%` and grows right (bull) or left (bear) from a center line (`:6-21,27`).
- When `total_usd` is null, the row shows "No pool close within 3 days of both dates; no split shown." (`:53-54`).
- Each row shows the start and end prices with their price days, links the `filing` to `end_source_url`, and the section links the GeckoTerminal pool `https://www.geckoterminal.com/solana/pools/<pool>`.
- `formatUsd` is always signed and uses B (2 decimals), M (1 decimal) or K (0 decimals) (`lib/treasury.ts:69-74`).

**Status page (`/status`, `lib/status.ts`)**:
- **Speech sources** (`components/SpeechSources.tsx`, `lib/speech-sources.ts`). Lists every stream source with its speech switch and whether a session is running. Anyone sees the state; only an admin gets the switches. With `FIBER_ADMIN_TOKEN` set and no admin cookie, the panel shows a token form.
  - `POST /api/admin/login` takes JSON `{token}` and compares SHA-256 digests with `timingSafeEqual`. A match sets the `fiber_admin` cookie: an HMAC-SHA256 of a fixed label keyed by the token (never the token itself), `HttpOnly`, `SameSite=Strict`, `Secure` in production, 30 days. Changing the token logs everyone out. `POST /api/admin/logout` clears it.
  - `POST /api/sources/<id>/speech` takes JSON `{on: boolean}` and writes `sources.speech`, the same write as `fiber speech on|off`. Like `/api/labels`, it refuses a foreign `Origin` (403) and anything but `application/json` (415). Without the admin cookie it answers 401, with admin off 403, and for a source that cannot take speech 404. Tests: `web/lib/admin.test.ts`.
- **Speech service.** `speechHealth()` reads the `speech_host` row that each sync rewrites; it makes no request to the GPU host. With no row it shows "Unreachable at the GPU box: never heard from it". With a row older than 30 s it shows "last heard N s ago". Otherwise it shows "Reachable at the GPU box" with the profile, ASR model, device, and "N live of capacity" (`:95-106`; page `:44-57`).
- **Streams.** `streamSessions()` returns sessions that are live or starting, created in the last 24 h, or that have a segment in the last 24 h, ordered `created_at desc` (`:67-89`). Each row shows source, `StatusBadge`, started time, last segment time, and a YouTube video link.
- **LLM, last 24 h.** `llmCost(24)` "uses the same queries as `fiber cost --hours 24`" (`:127`). Per `(step, model)` it shows calls, errors, cost (`usage.cost_usd`), fresh input, cache write, cache read, and output tokens, with a total row. The note line shows triaged-in items, repeat stories skipped, gate yes/no counts (`llm_calls.output->>'extract'`), ok signals (major count), and cost per ok signal. The table carries `data-llm-calls` and `data-extract-calls`.
- **Sources.** `sourceStatus()` (`:24-62`) reports per source:
  - name and id, group, and last poll ("watched" for streams; "failed" with the `poll_error` tooltip)
  - last new item (max `ingested_at`), items in the last 24 h, and items triaged in during the last 24 h
  - extract policy (`always` or `gate`; "none" for treasury)
  - **Pending**: triaged in, not a repeat story, not a treasury source, no successful extract call, fewer than 3 extract attempts, and not screened out by a successful gate call that output `extract: false`.

### 7. Live

The SSE route, `SignalFeed`, `LiveFeed`, `LiveHero` and `StatusBadge` are described in Part 2, section 4. One detail matters for the web code: `SignalFeed` reads `maxSignalId()` before `listSignals()`, so a signal that lands between the two queries is streamed rather than lost (`web/components/SignalFeed.tsx:10-12`).

### 8. Theming and styling

- Tailwind CSS v4 through `@tailwindcss/postcss` (`postcss.config.mjs`) and `@import "tailwindcss"` (`app/globals.css:1`). There is no `tailwind.config` and no component library. Every component uses inline utility classes, with arbitrary values such as `text-[13px]` and `max-w-[1352px]`.
- **Design tokens** are CSS custom properties on `:root`. The default is **dark** (`color-scheme: dark`, `--bg #09090b`, `--accent #7aaefc`, ...; `globals.css:3-24`). Light values apply under `:root[data-theme="light"]` and, when the OS prefers light, under `:root:not([data-theme="dark"])` inside a media query. The light block appears twice in full (`:27-48`, `:50-73`).
- Token set: `bg`, `surface`, `sunk`, `line`, `ink`, `ink-soft`, `ink-faint`, `accent`, `accent-chip`, `bull`, `bear`, `live`, `warn`, `kind-{announcement,metric,roadmap,opinion,fact}`, and `flash`.
- `@theme inline` maps the tokens to Tailwind colors (`bg-surface`, `text-ink-soft`, `text-bull`, ...) and sets `--font-sans` to Schibsted Grotesk (`:75-90`). Kind colors are not Tailwind colors; the card applies them through inline `style={{color: var(--kind-…)}}`.
- **Theme toggle** (`components/ThemeToggle.tsx`): reads `data-theme`, else `prefers-color-scheme`, flips the value, and writes `document.documentElement.dataset.theme` and `localStorage.theme`. Both icons are always rendered, and CSS hides one according to the theme so server and client markup match (`globals.css:116-133`). The inline head script in the layout re-applies the stored theme before paint, and `<html suppressHydrationWarning>` covers the attribute mismatch.
- Body text is 15 px with antialiasing (`globals.css:96-101`). Cards use `rounded-xl border border-line bg-surface`. Polarity is shown as ▲ bull, ▼ bear, ● faint across cards, panels and tallies.

### Known gaps
1. **Labels API has no auth.** A request with no `Origin` header (curl, server-to-server) passes the cross-origin check (`api/labels/route.ts:9`). Anyone who can reach port 3100 can write `labels` rows, and those rows feed `fiber score`.
2. **Live items can be ordered wrong.** Signals arrive over SSE by `id` (`signalsAfter`, ordered `v.id asc`) and are always prepended. The feed itself sorts by display time `at = coalesce(published_at, created_at)`, so a newly extracted claim about an old article jumps to the top until reload.
3. **The SSE high-water mark is not filter-aware.** `maxSignalId()` is `max(id)` over all `signals`. That is harmless, but it means the stream re-runs the full filtered query, including `groupSources()` when `source` is set, every 3 s for each open tab.
4. **Scope precedence differs.** The home page uses only one pick (`entity` > `speaker` > `voice`). The API routes pass all three scope params through `scopeFrom`, so a hand-built URL with several picks narrows by all of them there.
5. **`getSignal` ignores status and supersession.** It does not filter on status, so unverified and duplicate claims open fine, while siblings show `ok` only. Because it reads from `extracted`, a signal from a superseded extraction call returns 404 even though its row still exists.
6. **The market tally bar ignores the page's filters and scope.** It is always the last 24 h over all visible claims (`app/page.tsx:28`).
7. **The panel window list is hard-coded twice.** `Panels.tsx:61` uses `[1, 7, 30]` instead of `PANEL_WINDOWS`.
8. **Library code imports types from a component file.** `MarketTally`, `SignalMarketTag` and `MarketDirection` live in `components/MarketTags.tsx`, and `lib/types.ts`, `lib/queries.ts` and `lib/markets.ts` import them from there, so the dependency direction is inverted.
9. **Naming is inconsistent.**
   - The `crypto` source group is labelled "News" and includes non-crypto outlets such as `wsj-markets`, `nikkei-asia` and `sec-8k`.
   - The kind chip says "Numbers" while the card tag says "Metric".
   - Page headings are "Company Feed" and "Power Entities", but the nav says Companies and People.
10. **`/companies/[id]` accepts orgs and assets,** for example `cg:bitcoin`. The treasury split only appears for entities linked through `treasury_balances.entity_id`.
11. **The treasury price source is chosen loosely.** `listTreasuries` picks its price pool with `select pool from treasury_splits ... limit 1` without `order by`, and `TreasurySplit` labels the section with `splits[0].pool`.
12. **`listEntities` prefers said statements.** `latest` takes a said statement over a newer mention (`order by h.said desc, h.at desc`), so a person's card can show an older quote than the time it displays (`last_at` is the max across both).
13. **Panels' "neutral" bucket includes polarity `none`** (`lib/panels.ts:23`), while cards show nothing for either neutral or none.
14. **The env path depends on cwd.** `next.config.ts` loads `../.env` relative to the working directory, so starting Next from another directory skips it. `DATABASE_URL` then silently falls back to `postgres://localhost:5432/fiber`.
15. **The light-theme token block is duplicated** verbatim in `globals.css` (once for `data-theme`, once for the media query).
16. **Each live stream costs two sequential queries per poll.** `snapshot()` runs them for every session, and `LiveHero` polls every 5 s per tab. The query in `liveStreams` adds one correlated `max()` subquery per session.
17. **Status-page markup carries test hooks:** `data-status-page`, `data-speech`, `data-llm-calls`, `data-extract-calls`, `data-source`, `data-live-state`, `data-panels`, `data-pick`, `data-label-count`, `data-signal` and `data-status`.

## Reference: environment variables

The CLI loads the repo-root `.env` through `node --env-file=.env` (`package.json:9`). The web app loads the same file through `process.loadEnvFile("../.env")` (`web/next.config.ts:5`). `.env.example` lists only the first four rows.

| Variable | Read by | Default and effect |
|---|---|---|
| `DATABASE_URL` | CLI (`src/db/pool.ts:5`), web (`web/lib/db.ts:7`) | `postgres://localhost:5432/fiber` |
| `COINGECKO_API_KEY` | `src/coingecko-api.ts:14`, `src/enrich.ts:108` | Required. `cgHeaders()` throws without it. |
| `COINGECKO_API_PLAN` | `src/coingecko-api.ts:5` | `demo` switches to `api.coingecko.com` and the demo header. Anything else uses Pro. `enrich` ignores it. |
| `ANTHROPIC_API_KEY` | `src/llm.ts:141` | Set: Messages API with pinned `claude-sonnet-5-5` and `claude-haiku-5-5`. Unset: the logged-in `claude` CLI. |
| `SPEECH_TOKEN` | `src/speech.ts:138-139` | Required by `fiber speech serve`. Must match the GPU host's token. |
| `SPEECH_PORT` | `src/speech.ts:138` | Port for `fiber speech serve` on `127.0.0.1`. Default 3200. |
| `FIBER_WINDOW_S` | `src/poll.ts:93-97` | Stream window span in seconds. Default 90. Below 30 throws. |
| `FIBER_DEDUP` | `src/extract.ts:220` | Default on. `0` turns cross-source story dedup off. |
| `FIBER_GATE` | `src/extract.ts:221` | Default on. `0` turns the Haiku gate off for `gate` sources. |
| `FIBER_EXTRACT_THINKING` | `src/extract.ts:222` | Default on. `0` runs extraction without extended thinking. |
| `FIBER_BATCH` | `src/extract.ts:223` | Default off. Any value but `0` batches up to 5 gated RSS items per call. |
| `FIBER_EVAL_BUDGET_USD` | `src/eval.ts:20` | Default 8. Eval stops $0.25 before it. |
| `FIBER_EVAL_GATE_RUN` | `src/eval.ts:23` | Default `gate`. Names the gate eval run file. |
| `TEST_DATABASE_URL` | `test/poll.test.ts:10`, `eval/seed-test.ts` | `postgres://localhost:5432/fiber_test` |

The GPU host reads its own variables from `~/.config/fiber-speech.env`: `FIBER_URL`, `SPEECH_TOKEN`, `HF_TOKEN` (required for diarization), `SPEECH_DB`, `SPEECH_ARGS` and `FIBER_SPEECH_VENV`. See Part 2, section 2.

## Reference: where to look for what

| To understand or change | Start at |
|---|---|
| A CLI command or flag | `src/cli.ts` |
| The schema | `db/migrations/`, applied by `src/db/migrate.ts` |
| Which feeds are read | `registry/sources.json`, then `pnpm fiber seed` |
| Which people and companies are tracked | `registry/entities.json`, `src/registry.ts`, `src/solana-registry.ts` |
| Why an item was triaged in or out | `src/triage.ts`, table `item_mentions` |
| Why an item was skipped | `src/extract.ts` (`screen`, `pendingItems`), `src/dedup.ts`, `src/gate.ts` |
| What the extractor is told | `prompts/extract/v5.md` (the default), `src/prompt.ts` (`userMessage`, `buildSchema`) |
| Why a claim is unverified | `isGrounded` and `normalize` in `src/extract.ts` |
| Market tags | `src/classify.ts`, `prompts/classify/v1.md` |
| A price move or a missing one | `src/move-math.ts` (windows, settle, edges), `src/moves.ts` (job), `src/move-prices.ts` (sources) |
| Transcription and voices | `speech/src/fiber_speech/`, `src/speech.ts`, `src/speakers.ts` |
| A card's text | `web/lib/queries.ts` (`toView`), `web/components/SignalCard.tsx` |
| LLM spend | `pnpm fiber cost --hours 24`, or the `/status` page |
| Extraction quality | `pnpm fiber label`, `pnpm fiber score`, `src/eval.ts`, `eval/runs/report.json` |
| Tests | `pnpm test` (backend, needs the `fiber_test` database), `pnpm --dir web test`, `cd speech && uv run pytest` |
