import type { Db } from './db/pool.ts';
import { CoinGeckoError } from './market-data.ts';
import { benchmarkFor, claimStart, elapsedWindows, type ClaimKind, moveTargets, RETENTION_DAYS, type MoveWindow } from './move-math.ts';
import { captureCategories, categoryMove, coinMove, poolMove } from './move-prices.ts';
import { SOL_MINT } from './solana-registry.ts';
import { ON_SOLANA_SQL } from './registry.ts';

type Claim = {
  id: string;
  kind: ClaimKind;
  start: number | null;
  linked: string[];
  tags: string[];
  saved: { target: string; window: MoveWindow }[];
};
export type PriceAsset = { coin: string; mint: string | null; pool: string | null };
export type PriceMove = NonNullable<Awaited<ReturnType<typeof coinMove>>>;
export type PriceSource =
  | { kind: 'category'; id: string; dataSource: 'coins'; hasSolanaMint: false }
  | { kind: 'pool'; id: string; pool: string; mint: string; dataSource: `onchain:${string}`; hasSolanaMint: true }
  | { kind: 'coin'; id: string; dataSource: 'coins'; hasSolanaMint: false };
export type Observed = (key: string, load: () => Promise<PriceMove | null>) => Promise<PriceMove | null>;

export async function loadPriceAssets(db: Db): Promise<Map<string, PriceAsset>> {
  const { rows } = await db.query<PriceAsset>(
    `select meta->>'coingecko_id' as coin, meta#>>'{platforms,solana}' as mint, meta->>'solana_pool' as pool
     from entities where type = 'asset' and meta->>'coingecko_id' is not null`,
  );
  return new Map(rows.map((asset) => [asset.coin, asset]));
}

export function priceSource(target: string, assets: ReadonlyMap<string, PriceAsset>): PriceSource {
  const id = target.slice(target.indexOf(':') + 1);
  if (target.startsWith('cat:')) return { kind: 'category', id, dataSource: 'coins', hasSolanaMint: false };
  const asset = assets.get(id);
  // Without a pinned pool, a Solana token falls back to CoinGecko's aggregated price (benchmark BTC).
  const pool = asset?.pool ?? null;
  const mint = pool ? (id === 'solana' ? SOL_MINT : asset?.mint ?? null) : null;
  if (pool && mint) return { kind: 'pool', id, pool, mint, dataSource: `onchain:${pool}`, hasSolanaMint: true };
  return { kind: 'coin', id, dataSource: 'coins', hasSolanaMint: false };
}

export function sourceMove(db: Db, source: PriceSource, start: number, end: number, now: number): Promise<PriceMove | null> {
  if (source.kind === 'category') return categoryMove(db, source.id, start, end);
  if (source.kind === 'pool') return poolMove(db, source.pool, source.mint, start, end, now);
  return coinMove(db, source.id, start, end, now);
}

export function makeObserved(label = 'moves'): Observed {
  const unavailable = new Set<string>();
  return async (key, load) => {
    if (unavailable.has(key)) return null;
    try {
      return await load();
    } catch (error) {
      // One bad series must not stop the pass; it is retried on the next one.
      if (!(error instanceof CoinGeckoError) || error.status !== 404) console.error(`${label}: ${key}: ${(error as Error).message}`);
      unavailable.add(key);
      return null;
    }
  };
}

export async function benchmarkMove(
  db: Db,
  benchmarkId: string,
  assets: ReadonlyMap<string, PriceAsset>,
  start: number,
  end: number,
  now: number,
  observed: Observed,
): Promise<PriceMove | null> {
  const solPool = benchmarkId === 'solana' ? assets.get('solana')?.pool : null;
  const onchain = solPool
    ? await observed(`pool:${solPool}`, () => poolMove(db, solPool, SOL_MINT, start, end, now))
    : null;
  return onchain ?? await observed(`coin:${benchmarkId}`, () => coinMove(db, benchmarkId, start, end, now));
}

// The coin an `about` entity `e` prices through: an asset on Solana, or a company org's Solana xStock.
const COIN_SQL = `(case when e.type = 'asset' and ${ON_SOLANA_SQL} then e.meta->>'coingecko_id'
                        when e.type = 'org' then nullif(e.meta->>'coingecko_stock_id', '') end)`;

type Origin = { linked: boolean; tags: string[]; macro: string[] };

/** Each move target and what put it there: a linked asset, a direct tag, or macro tags it proxies for. */
function origins(
  { linked, tags }: { linked: string[]; tags: string[] },
  extra?: ReadonlyMap<string, readonly string[]>,
): Map<string, Origin> {
  const out = new Map<string, Origin>();
  const at = (target: string) => out.get(target) ?? out.set(target, { linked: false, tags: [], macro: [] }).get(target)!;
  for (const target of moveTargets(linked)) at(target).linked = true;
  for (const tag of tags) {
    for (const target of moveTargets([tag], extra)) {
      const o = at(target);
      o.tags.push(tag);
      if (target !== tag) o.macro.push(tag);
    }
  }
  return out;
}

async function loadDiscoveredTargets(db: Db): Promise<Map<string, string[]>> {
  const { rows } = await db.query<{ market: string; targets: unknown }>(
    `select meta->>'market' as market, meta->'targets' as targets
     from entities
     where type = 'topic' and meta ? 'discovered' and meta->>'status' = 'live'
       and meta->>'market' is not null`,
  );
  const out = new Map<string, string[]>();
  for (const row of rows) {
    if (!Array.isArray(row.targets)) continue;
    const targets = row.targets.filter((t): t is string => typeof t === 'string');
    if (targets.length) out.set(row.market, targets);
  }
  return out;
}

// Only claims young enough to have a window still open (or filed recently from a backfill), unless backfilling.
async function loadClaims(db: Db, now: number, backfill: boolean) {
  const { rows } = await db.query<Omit<Claim, 'start'> & { first_said_at: Date; timed: boolean }>(
    `select c.id::text, c.first_said_at, first.kind, first.published_at is not null as timed,
            array(
              select 'coin:' || ${COIN_SQL}
              from edges a join entities e on e.id = a.dst_id
              where a.src_kind = 'claim' and a.src_id = c.id::text and a.rel = 'about' and a.dst_kind = 'entity'
                and a.retracted_at is null and ${COIN_SQL} is not null
            ) as linked,
            array(
              select e.meta->>'market'
              from edges a join entities e on e.id = a.dst_id
              where a.src_kind = 'claim' and a.src_id = c.id::text and a.rel = 'about' and a.dst_kind = 'entity'
                and a.retracted_at is null and e.type = 'topic' and e.meta->>'market' is not null
                and coalesce(e.meta->>'status', 'live') = 'live'
            ) as tags,
            coalesce((select jsonb_agg(jsonb_build_object('target', m.target, 'window', m."window"))
                      from claim_moves m where m.claim_id = c.id), '[]') as saved
     from claims c
     left join lateral (
       select ep.kind, ep.published_at
       from edges ev join spans sp on ev.dst_id = sp.id::text
         join episodes ep on ep.id = sp.episode_id
       where ev.src_kind = 'claim' and ev.src_id = c.id::text and ev.rel = 'evidenced_by' and ev.dst_kind = 'span'
         and ev.retracted_at is null
       order by sp.said_at, sp.id limit 1) first on true
     where c.status = 'live' and not exists (select 1 from video_claims v where v.claim_id = c.id)
       and ($1 or c.first_said_at > $2::timestamptz - interval '1 day' * ${RETENTION_DAYS} or c.created_at > $2::timestamptz - interval '1 day' * ${RETENTION_DAYS})
     order by c.first_said_at desc, c.id desc`,
    [backfill, new Date(now)],
  );
  // An article with no publish time is dated by when Fiber saw it, which says nothing about the market at the time.
  return rows.flatMap(({ first_said_at, timed, ...claim }) =>
    claim.kind ? [{ ...claim, start: timed ? claimStart(claim.kind, first_said_at) : null }] : []);
}

export async function computeMoves(db: Db, now = Date.now(), backfill = false) {
  // ponytail: windows close within 7 days, so older responses are only refetch savings; drop them to bound the table.
  await db.query(`delete from coingecko_cache where fetched_at < $1::timestamptz - interval '1 day' * ${RETENTION_DAYS}`, [new Date(now)]);
  const assets = await loadPriceAssets(db);
  const discovered = await loadDiscoveredTargets(db);
  const claims = (await loadClaims(db, now, backfill)).map((claim) => ({ ...claim, origins: origins(claim, discovered) }));
  // Snapshot sectors on every pass, claim or not, so a later claim has a "before" to measure from.
  await captureCategories(db, now).catch((error) => console.error(`moves: categories: ${(error as Error).message}`));

  let saved = 0;
  const observed = makeObserved('moves');

  for (const claim of claims) {
    const { start } = claim;
    if (start === null || !claim.origins.size) continue;
    for (const { name, end } of elapsedWindows(claim.kind, start, now)) {
      const benchmarks = new Map<string, PriceMove | null>();
      for (const [target, origin] of claim.origins) {
        if (claim.saved.some((move) => move.target === target && move.window === name)) continue;
        const source = priceSource(target, assets);
        const move = await observed(target, () => sourceMove(db, source, start, end, now));
        if (!move) continue;

        const benchmarkId = benchmarkFor(target, source.hasSolanaMint);
        if (!benchmarks.has(benchmarkId)) {
          benchmarks.set(benchmarkId, await benchmarkMove(db, benchmarkId, assets, start, end, now, observed));
        }
        const benchmark = benchmarks.get(benchmarkId);
        if (!benchmark) continue;

        // The pipeline may have retracted the claim or its edges while prices loaded; write only if the claim is live and an origin still stands.
        // `for share` waits out a concurrent retraction and then sees it, or makes the retraction (and its trigger's delete) wait for this insert.
        const direct = origin.linked || origin.tags.length > origin.macro.length;
        const { rowCount } = await db.query(
          `insert into claim_moves (claim_id, target, "window", start_price, end_price, pct_move, benchmark, benchmark_pct, data_source, via)
           select $1::bigint, $2, $3, $4, $5, $6, $7, $8, $9, $10
           where exists (select 1 from claims where id = $1::bigint and status = 'live' for share) and exists (
             select 1 from edges a join entities e on e.id = a.dst_id
             where a.src_kind = 'claim' and a.src_id = $1::bigint::text and a.rel = 'about' and a.dst_kind = 'entity'
               and a.retracted_at is null and (
                 'coin:' || ${COIN_SQL} = $2
                 or (e.type = 'topic' and coalesce(e.meta->>'status', 'live') = 'live' and e.meta->>'market' = any($11::text[]))))
           on conflict (claim_id, target, "window") do nothing`,
          [claim.id, target, name, move.startPrice, move.endPrice, move.pct, benchmarkId, benchmark.pct,
            source.dataSource, direct ? null : origin.macro.join(', '), origin.tags],
        );
        saved += rowCount ?? 0;
      }
    }
  }
  return { claims: claims.filter(({ origins }) => origins.size).length, saved };
}
