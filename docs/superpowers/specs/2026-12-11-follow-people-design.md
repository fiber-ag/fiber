# Follow people: X posts first, then audio appearances

Date: 2026-12-11. Status: approved. Replaces the 2026-12-10 audio-first draft.

## Intent

Fiber's moat is its data, and the data is people's opinions. Not articles. Raw posts bought from a vendor are not a moat,
since anyone can buy the same feed. What nobody else has is the record Fiber builds on top: every opinion a named person
gives about markets, the economy, or the events of the day (the post-quantum threat to Bitcoin, Jensen Huang at a Senate
hearing), quoted word for word, linked to the markets it touches, and lined up against what those markets did next.
Over time each person gets a track record.

Today Fiber collects by channel: a feed, a Telegram channel, a YouTube channel or a live stream, with the speaker worked
out afterwards. This design turns that around. Fiber follows **people**. For each person on a watchlist it collects what
they say, first their X posts, then the audio and video where they speak, on their own channels and as a guest on other
people's shows. Everything flows through the existing claim, move and verdict pipeline.

X posts come first because the author of a post is its speaker and the post carries its exact time, so a claim can be
attributed and measured with no guessing. Audio comes second because captions cannot tell host from guest.

## Decisions made in the conversation

| Decision | Choice |
|---|---|
| What the data is | Named voices: who said what, and how the markets moved after. Not crowd mood. |
| Which opinions | Every opinion about markets, the economy, or current events that can touch a market. Not only dated predictions, not only direction. |
| How Fiber decides what to collect | Follow people first. Primary event sources (a hearing, a keynote) are added after. |
| Order of sources | X posts through Apify first, then audio and video. |
| X access | Apify scrapers, accepting the X terms risk in a public repo. Not Grok, not the official X API key. |
| Audio: own channels or guest appearances | Both. Guest appearances are where most of the wanted voices speak. |
| Audio: who said what before diarization | Collect now, count later. Caption transcripts cannot separate host from guest, so their claims are kept as "speaker unverified" and stay off a person's record until the box transcribes the appearance with diarization. |
| Audio: what "after" means for a recording | Moves start at the publish time, labeled "after it went public". Live broadcasts and hearings keep the time the words were said. |

## Goals

1. A watchlist of people. Each followed person has an X handle and, for stage 2, owned YouTube channels and podcast feeds.
2. **X posts.** Every new original post and quote post by each followed person becomes an item, with the author as its
   speaker and the post time as its time. The existing stages run on it unchanged: triage, arguments, review, moves,
   verdicts.
3. X claims count toward a person's record at once, because the author is certain.
4. **Spaces discovery.** Links to X Spaces in followed people's posts are kept, for the audio stage.
5. **Audio appearances** (stage 2). For each person, find recent episodes where they speak, on their own channels and as
   a guest, by name search on YouTube and Podcast Index. An appearance counts only once Fiber confirms the person speaks
   in it.
6. Each person's page shows their claims with the moves after. Opinions and facts are listed with their moves; only
   predictions are scored true or false (scoring opinions against later moves is a later project, my call).
7. Topic entities for current events (for example quantum, AI policy, chip export controls), each mapped by hand to the
   CoinGecko-priced markets it can move, so event opinions reach a market.

## Non-goals

- The official X API, Grok, Farcaster, Bluesky. The X reader sits behind an adapter so the official API can replace
  Apify later without touching the rest.
- Replies as standalone opinions in stage 1 (a reply is often meaningless without the post it answers). Retweets.
- Searching for *everyone* talking about an event (event-first collection).
- Crowd sentiment, anonymous voices, follower graphs, engagement metrics as a signal.
- Markets with no CoinGecko price (Treasury yields, the S&P index itself). Macro opinions keep using the existing macro
  proxy targets in `src/classify.ts` and `src/moves.ts`.
- Real-time. A poll every few minutes to an hour is fine.

## Anti-goals

- **A quote pinned on the wrong person.** Worse than a missing quote. On X: a retweet, or the quoted part of a quote post,
  recorded as the follower's own words. In audio: a host's opinion recorded as the guest's, or a mention counted as an
  appearance. This carries over the anti-goal from `2026-12-09-youtube-video-claims-design.md`.
- **A missed post that looks like silence.** If the scraper silently drops posts, a person's record is skewed. Gaps must
  be measurable (see Success).
- **An AI-invented link from a topic to a market.** Topic-to-market mappings are written and reviewed by a human.
- **Runaway spend.** Apify runs are metered per result. A cap per day stops the reader, and every run's cost is recorded.
- **Getting blocked on YouTube.** Search is rate-limited and a bot check stops the run, as in `src/videos/fetch.ts`
  (`BLOCKED`).

## Constraints

- **X terms.** Apify scrapers read X against X's terms. The owner accepted this risk for a public repo. The Apify token is
  a server-side secret like the other keys.
- **Scrapers are third-party.** Each Apify actor is written by an independent developer and can break or disappear.
  Two fit (from their Apify pages, 2026-12-11, not tested): `kaitoeasyapi/twitter-x-data-tweet-scraper-pay-per-result-cheapest`
  ($0.10 to $0.14 per 1k results, about 51K users) and `apidojo/tweet-scraper` ($0.40 per 1k, at least 50 tweets per
  query, API use needs a paid Apify plan, one concurrent run, warns some tweets may be missing).
- **Cost estimate** (not measured): 200 people at about 10 posts a day is about 60k posts a month, so about $6 to $24 a
  month plus the Apify plan.
- `poll` reads each source through a fetcher keyed by source kind (`FETCHERS` in `src/poll.ts`), which takes a URL and
  returns `FeedItem`s. Items have one `source_id`, a URL, title, body and `published_at`.
- A claim's speaker comes from its evidence edge (`speaker_source` is `title` or `transcript` in `src/pipeline/merge.ts`).
  A post's author is a new, stronger source.
- Audio constraints (stage 2): YouTube recorded uploads use captions (`src/videos/fetch.ts`), which carry no speaker turns.
  The GPU box (`stream/`) handles live streams only; recorded audio is the next project in
  `2026-12-10-stream-box-design.md`. The box runs 5 live streams at once on one A5000 (measured 2026-12-10).
  `videos.source_id` references `sources`, every `rss` source is polled, and YouTube `rss` sources with `speech` on are
  listed whole by `fiber videos sync`.
- The CoinGecko hackathon (submission about 2026-12-15) rules that CoinGecko data must be core. This work lands after the
  submission (my call, following the 2026-12-07 X data note).

## Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| **B. X posts through a third-party reader (Apify)** | Author and time are certain, short opinions fit "every opinion", posts link to Spaces. Against X's terms; scrapers can break or drop posts. | **Stage 1.** |
| **A. Audio and video** (podcasts, YouTube, Spaces through the transcript path) | Free, legal, reuses `videos` and the speech box, richest opinions. Captions cannot separate host from guest; audio-only needs the box. | **Stage 2.** |
| C. Open networks (Farcaster through Neynar's free tier, Bluesky Jetstream) | Free and legal. Fewer of the wanted voices are there. | Later, same watchlist. |
| Official X API (about $5 per 1k posts) | Within X's terms, 25 to 50 times the cost. | Not now; the adapter keeps it a swap. |

Within B, SocialData and twitterapi.io were the other readers considered. The owner picked Apify.

## Design

### Data shape

- **Watchlist.** A person is followed when its entity is marked followed. Person entities already exist (36 in
  `registry/entities.json`), most with `meta.x_handle`.
- **Channels per person.** Zero or more owned channels: the X handle, and for stage 2 YouTube channel ids and podcast
  feed URLs.
- **Post item.** One X post as an `items` row: the post URL, its text as body, its exact time as `published_at`, the
  author's person entity, the post id, and for a quote post the quoted text kept apart from the author's own text.
- **Reader run.** One Apify run: when, which handles, the actor, items returned, cost, and the cursor (newest post id or
  time per handle) it advanced to.
- **Appearance** (stage 2). One episode in which a followed person may speak: the person, the platform (`youtube` or
  `podcast` or `x_space`), the platform's id, title, publish time, how it was found (`own_channel`, `search` or
  `post_link`), and a status that moves `candidate` to `queued` to `confirmed` or `rejected`, with the reason.

### Stage 1: X posts

**Reading.** A new source kind `x` with one reader. Each poll batches the followed handles into as few Apify runs as the
actor allows, asks only for posts newer than each handle's cursor, and advances the cursor only after the items are
stored, so a crash re-reads rather than skips. Retweets are dropped. Replies are dropped in stage 1. The actor id and the
Apify token come from config, behind an adapter whose output is Fiber's own post shape, so another actor or the official
API is a swap.

**Speaker.** The author is the speaker. Claims extracted from a post get an evidence edge with `attribution: primary`
and a new `speaker_source: author`, pointing at the followed person. Text inside a quoted post is context, never the
author's words: arguments may read it, but no claim's quote may come from it.

**Time and moves.** `published_at` is the exact post time, so X claims get the normal feed move windows from that time.

**Counting.** X claims count toward `speaker_hit_rates` like any claim with a known speaker. The hit-rate views today are
built on video predictions (`db/migrations/032_hit_rates.sql`); they must cover X claims too.

**Spaces.** A post that links to an X Space records a stage 2 appearance with `found_by = post_link`.

**Spend.** A daily result cap per run and per day; when reached, the reader stops until the next day and the status page
says so. Each run's cost is stored.

### Stage 2: audio appearances

**Discovery.**
1. Own channels, listed with the existing `listVideos` path and fetched as captions (not handed to the box). Uploads on a
   person's own channel go through the same confirmation, since their show also has guests (my call).
2. YouTube search per followed person, sorted by date, for the full name. A result becomes a candidate only when the full
   name or a registered alias is in its title or description, and it is longer than a short clip.
3. Podcast Index search (free API key) by person name, same filter. An episode with a YouTube copy is processed from
   YouTube; an audio-only episode waits as `candidate` until the box transcribes recorded audio.
4. Spaces found through post links wait for the box the same way.

Discovered shows are never followed whole: adding one appearance must not make `poll` or `fiber videos sync` read the
rest of that show.

**Confirmation (does the person speak in it?).** The existing steps cannot answer this for captions:
`nameStreamSpeakers` skips sessions with no voice labels (`skip (no voices)`, `src/pipeline/speaker.ts:121`), and
`titleSpeaker` returns null for titles with "interview", "conversation", "panel" or "fireside". So stage 2 needs a new,
cheap check over the caption transcript, title and description: the person is confirmed when the episode presents them as
a guest or host (an introduction, a sign-off, a title naming them as guest) with a quoted span as evidence. Otherwise the
appearance is `rejected` with the reason. It runs before the arguments pass, so a rejected candidate never pays for
claim extraction.

**Attribution.** In a captions transcript, claims from a confirmed appearance are stored with their speaker
**unverified**: not linked to the person as voiced, not on the person's record, not counted. When the box transcribes
recorded audio with diarization, the appearance is re-run through the box path and its claims are attributed then.

**Moves.** Appearance claims get moves from the episode's publish time, labeled "after it went public". This lifts, for
appearance claims only, the exclusion in `loadClaims` (`src/moves.ts:127`). Other video claims are unchanged.

**Counting.** Attributed appearance claims carry a switch, off at the start. The owner reviews a sample; once speaker
errors are near zero, it is turned on (my call). Claims from rejected appearances are excluded explicitly.

### Topics to markets

New topic entities follow the existing `t:*` shape (today `t:rates` through `t:liquidity`, each with `meta.market`).
Each new topic names the CoinGecko-priced targets it can move: coins, CoinGecko categories, or company orgs priced
through their Solana xStock (`meta.coingecko_stock_id`, as `src/story-moves.ts` already uses). For example, a quantum
topic maps to BTC; an export-controls topic maps to NVIDIA's xStock and the AI category. Written and reviewed by hand.

### Event sources

After people-first runs: a hearing, a speech or a keynote is added as a single video URL by hand, through the `videos`
path.

### Sequencing

0. **Spike (throwaway).** With the owner's Apify token, run 20 followed handles through both actors for the same window
   and compare against x.com: posts missed, retweets and replies flagged correctly, quote text separable, cost billed.
   Pick the actor from the result.
1. X reader for the watchlist: source kind, adapter, cursor, spend cap, post items with author speaker, moves, hit rates.
   Ends when a followed person's new post becomes a claim on their page with the author as speaker, its move after, and
   a retweet from them produces nothing.
2. Topic entities and their market mappings for the first current-event topics.
3. Audio: owned channels, YouTube search, confirmation, unverified claims with moves from publish time.
4. Podcast Index discovery; audio-only episodes and Spaces queue for the box.
5. After the box takes recorded audio: diarized re-runs that attribute appearance claims, then the speaker-error review
   and the counting switch.

### Success

- **X coverage.** On a periodic sample of followed handles, the share of their original posts in a window that Fiber
  stored, checked against x.com. This is the number that says the scraper is not silently dropping posts.
- **Cost.** Dollars per month and per stored post, from the run records.
- **Claims per person per week**, by source.
- Stage 2: confirmed appearances per person per week, the share of candidates confirmed, and the speaker-error rate on a
  reviewed sample of attributed appearance claims.

### Calls made after review (my calls; the owner can overturn any)

- **First read of a newly followed handle** backfills 90 days. Estimate: 200 people at about 10 posts a day is about
  180k posts once, about $18 to $72. Moves for those claims run with backfill, so `loadClaims`' retention filter does
  not hide them. Backfilled predictions whose date has passed get verdicts at once; that is wanted, it is the day-one
  record.
- **What a person's record counts**: claims in their own words. X posts (`speaker_source: author`), video claims with a
  known speaker as today, and article claims whose evidence is `attribution: primary`. A `reported` attribution ("Saylor
  said, according to...") is shown on the page but never counts. The hit-rate views are rewritten over every claim that
  meets this rule, not only video predictions.
- **Merges never cross speakers for the record.** When resolve merges near-duplicate claims from different speakers, each
  speaker keeps a counted claim of their own: resolve gets a same-speaker guard for merges, and cross-speaker duplicates
  are linked, not merged.
- **Existing YouTube channel sources stay as they are.** Their title and transcript speaker rules keep counting. The
  stage 2 "unverified until diarized" rule applies only to appearances found through the watchlist.
- **Topic-to-market mappings**: the builder drafts them, the owner reviews them before they merge; nothing goes live
  unreviewed. First topics, from the conversation: post-quantum risk (BTC, ETH), AI chips and export controls (NVIDIA
  xStock, the AI category), AI policy (the AI category).
- **Plan scope**: the first plan covers steps 0 to 2 (spike, X reader, topics). Audio gets its own plan once stage 1 runs.

## Left to the builder

- Table and column names, and whether "followed" and channels live in entity `meta` or in their own table.
- Whether the `x` source is one row for the whole watchlist or one per handle, as long as runs are batched.
- Poll cadence, the daily caps, and the coverage sample size and cadence.
- How discovered shows get a `sources` row without being polled or listed whole.
- YouTube search cadence, results per search, clip-length threshold, rate limit.
- Which existing person entities start on the watchlist, until the owner supplies the list.
- The person-page layout.
