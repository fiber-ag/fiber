# Retire Article Sources Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop polling 15 article sources on prod while keeping their history, so a source drops out by removing it from `registry/sources.json`.

**Architecture:** A nullable `sources.retired_at` column. `seed` stamps every source row missing from the registry and clears it on listed rows. The three readers that choose sources to fetch skip retired rows.

**Tech Stack:** TypeScript on Node (`node --test`), Postgres, plain SQL migrations in `db/migrations/`.

**Spec:** `docs/superpowers/specs/2026-12-13-retire-article-sources-design.md`

## Global Constraints

- No deleting items, claims, or any other history from cut sources.
- Cut exactly these 15 ids: `coindesk`, `theblock`, `decrypt`, `cointelegraph`, `helius`, `bloomberg-markets`, `bloomberg-economics`, `wsj-markets`, `marketwatch`, `nikkei-asia`, `businesswire`, `prnewswire`, `sec-8k`, `sec-form4`, `watcherguru`.
- Keep `coingecko-news`, `coingecko-treasury`, every `*-yt` feed, `fed-press`, `fed-speeches`, `ecb-press`, `boj`, `boe`, `bea`, `bls-*`, `sec-press`, `esma`, every `stream`, and `x`.
- `src/rss.ts` stays, because YouTube and macro feeds use it.
- Run tests with `pnpm test` (needs `TEST_DATABASE_URL` or local `fiber_test`).

## Review Focus

- A source removed and later re-added to the registry must poll again after the next seed. Task 1 tests this.
- Seeding twice must not move `retired_at` forward. The first retire time stays. Task 1 tests this.
- A retired `rss` source that is a YouTube channel with `speech` on must leave `listedChannels`. Task 2 tests this.
- Before `seed` runs on prod, `retired_at` is null everywhere and nothing changes. No test. It's a rollout step in Task 3.
- `src/pipeline/episodes.ts:55` still lists kind `telegram`. Leave it, so watcherguru items already ingested still get processed.

---

### Task 1: Retire column and seed stamping

**Files:**
- Create: `db/migrations/044_source_retired.sql`
- Modify: `src/registry.ts` (add a function, call it in `seed` after the source upsert loop near line 266, inside the transaction)
- Test: `test/registry.test.ts`

**Interfaces:**
- Produces: `export async function retireMissingSources(db: Db | pg.PoolClient, ids: string[]): Promise<void>` in `src/registry.ts`. Also the column `sources.retired_at timestamptz` (nullable).

- [ ] **Step 1: Write the failing test** in `test/registry.test.ts`, using `withSchema` from `./schema.ts`:

```ts
test('seed retires sources missing from the registry and revives them when listed again', () => withSchema('retire', async (db) => {
  await db.query(`insert into sources (id, kind, url, tier) values ('a', 'rss', 'https://a', 1), ('b', 'rss', 'https://b', 1)`);
  await retireMissingSources(db, ['a']);
  const first = (await db.query(`select id, retired_at from sources order by id`)).rows;
  assert.equal(first[0].retired_at, null);
  assert.ok(first[1].retired_at instanceof Date, 'b retired');
  await retireMissingSources(db, ['a']);
  const again = (await db.query(`select retired_at from sources where id = 'b'`)).rows[0];
  assert.equal(again.retired_at.getTime(), first[1].retired_at.getTime(), 'retire time is kept on re-seed');
  await retireMissingSources(db, ['a', 'b']);
  assert.deepEqual((await db.query(`select id from sources where retired_at is not null`)).rows, []);
}));
```

- [ ] **Step 2: Run it and check it fails**

Run: `node --test test/registry.test.ts`
Expected: FAIL. `retireMissingSources` is not exported.

- [ ] **Step 3: Add the migration and the function**

`044_source_retired.sql` holds `alter table sources add column retired_at timestamptz;`. The function runs one statement:
`update sources set retired_at = case when id = any($1) then null else coalesce(retired_at, now()) end`.
Call it in `seed` with `sources.map((s) => s.id)`, after the upsert loop and before `relinkToXStocks`.

- [ ] **Step 4: Run the test and check it passes**

Run: `node --test test/registry.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add db/migrations/044_source_retired.sql src/registry.ts test/registry.test.ts
git commit -m "feat(sources): retire sources missing from the registry on seed"
```

### Task 2: Fetchers skip retired sources

**Files:**
- Modify: `src/poll.ts:185` (`pollTreasury` query), `src/poll.ts:227` (`pollOnce` query), `src/videos/fetch.ts:74` (`listedChannels` query)
- Test: `test/poll.test.ts`, `test/videos-fetch.test.ts`

**Interfaces:**
- Consumes: `sources.retired_at` from Task 1.

- [ ] **Step 1: Write the failing tests**

In `test/poll.test.ts`, copy the 429 test's local server pattern:

```ts
test('pollOnce does not fetch a retired source', () => withSchema('poll_retired', async (db) => {
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/rss+xml' }).end('<rss><channel></channel></rss>'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/rss`;
    await db.query(`insert into sources (id, kind, url, tier, retired_at) values ('gone', 'rss', $1, 1, now())`, [url]);
    await pollOnce(db);
    assert.equal(hits, 0);
  } finally {
    server.close();
  }
}));
```

In `test/videos-fetch.test.ts`, check `listedChannels` against two speech-on YouTube rss rows, one retired:

```ts
assert.deepEqual((await listedChannels(db)).map((c) => c.id), ['solana-foundation-yt', 'live-yt']);
```

Here `live-yt` and `dead-yt` both use `url` of the form `https://www.youtube.com/feeds/videos.xml?channel_id=UC...` and `speech = true`, and `dead-yt` has `retired_at = now()`.

- [ ] **Step 2: Run them and check they fail**

Run: `node --test test/poll.test.ts test/videos-fetch.test.ts`
Expected: FAIL. `hits` is 1, and `dead-yt` is listed.

- [ ] **Step 3: Add `and retired_at is null` to the three queries**

- [ ] **Step 4: Run them and check they pass**

Run: `node --test test/poll.test.ts test/videos-fetch.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/poll.ts src/videos/fetch.ts test/poll.test.ts test/videos-fetch.test.ts
git commit -m "feat(sources): skip retired sources when polling and listing channels"
```

### Task 3: Cut the registry and delete the Telegram fetcher

**Files:**
- Modify: `registry/sources.json` (remove the 15 ids in Global Constraints)
- Modify: `src/poll.ts` (drop the `./telegram.ts` import at line 8 and the `telegram` key in `FETCHERS` at line 137)
- Delete: `src/telegram.ts`, `test/telegram.test.ts`, `test/fixtures/telegram-watcherguru.html`

- [ ] **Step 1: Make the edits and deletions above**

- [ ] **Step 2: Check the registry holds exactly the kept set**

Run: `node -e 'const s=require("./registry/sources.json");console.log(s.length, s.filter(x=>x.kind==="rss"&&!x.id.endsWith("-yt")).map(x=>x.id).join(" "))'`
Expected: `32`, then exactly these 13 ids in file order: `sec-press esma fed-press fed-speeches ecb-press boj boe bls-empsit bls-cpi bls-ppi bls-jolts bls-eci bea`.

- [ ] **Step 3: Check nothing still references the deleted module and the suite is green**

Run: `grep -rn "telegram.ts\|fetchChannel" src test; pnpm test`
Expected: no grep output, all tests pass. `test/x-schema.test.ts` still finds the `x` source.

- [ ] **Step 4: Commit**

```bash
git add registry/sources.json src/poll.ts
git rm src/telegram.ts test/telegram.test.ts test/fixtures/telegram-watcherguru.html
git commit -m "chore(sources): cut 15 article sources and the unused Telegram fetcher"
```

- [ ] **Step 5: Prod rollout (needs operator go-ahead; pushing to main deploys)**

After the deploy has run `fiber migrate`, run `pnpm ssh 'pnpm fiber seed'`. Then check:
`pnpm ssh "psql -X fiber -Atc \"select id from sources where retired_at is not null order by id\""` lists exactly the 15 cut ids.
Watch `pnpm ssh journalctl --user -u fiber -n 200` for one poll cycle and check none of the 15 ids show up.
