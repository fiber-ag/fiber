import type { Db } from './db/pool.ts';
import { CoinGeckoError } from './market-data.ts';
import { benchmarkFor, claimTime, elapsedWindows, moveTargets, RETENTION_DAYS, type MoveWindow } from './move-math.ts';
import { captureCategories, categoryMove, coinMove, poolMove } from './move-prices.ts';
import { SOL_MINT } from './solana-registry.ts';

type Signal = Parameters<typeof claimTime>[0] & {
  id: string;
  linked: string[];
  tags: string[];
  saved: { target: string; window: MoveWindow }[];
};
type Asset = { coin: string; mint: string | null; pool: string | null };
type PriceMove = NonNullable<Awaited<ReturnType<typeof coinMove>>>;

type Origin = { linked: boolean; tags: string[]; macro: string[] };

/** Each move target and what put it there: a linked asset, a direct tag, or macro tags it proxies for. */
function origins({ linked, tags }: { linked: string[]; tags: string[] }): Map<string, Origin> {
  const out = new Map<string, Origin>();
  const at = (target: string) => out.get(target) ?? out.set(target, { linked: false, tags: [], macro: [] }).get(target)!;
  for (const target of moveTargets(linked)) at(target).linked = true;
  for (const tag of tags) {
    for (const target of moveTargets([tag])) {
      const o = at(target);
      o.tags.push(tag);
      if (target !== tag) o.macro.push(tag);
    }
  }
  return out;
}

// Only signals young enough to have a window still open, unless backfilling.
async function loadSignals(db: Db, now: number, backfill: boolean) {
  const { rows } = await db.query<Signal>(
    `select s.id::text, s.quote, i.body, i.published_at, src.kind,
            array(
              select 'coin:' || (e.meta->>'coingecko_id')
              from signal_entities se join entities e on e.id = se.entity_id
              where se.signal_id = s.id and e.type = 'asset' and e.meta->>'coingecko_id' is not null
            ) as linked,
            array(select sm.target from signal_markets sm where sm.signal_id = s.id) as tags,
            case when src.kind = 'stream' and ss.started_at is not null then (
              select jsonb_agg(jsonb_build_object(
                'at', round(extract(epoch from ss.started_at) * 1000 + g.t0 * 1000), 'text', g.text
              ) order by g.t0, g.seq, g.id)
              from stream_segments g
              where g.session_id = ss.id and g.windowed
                and g.t0 >= extract(epoch from i.published_at - ss.started_at) - 0.001
                and g.t0 < coalesce((
                  select extract(epoch from min(next.published_at) - ss.started_at) - 0.001
                  from items next where next.stream_session_id = ss.id and next.published_at > i.published_at
                ), 'Infinity'::float8)
            ) end as segments,
            coalesce((select jsonb_agg(jsonb_build_object('target', m.target, 'window', m."window"))
                      from signal_moves m where m.signal_id = s.id), '[]') as saved
     from signals s join items i on i.id = s.item_id join sources src on src.id = i.source_id
     left join stream_sessions ss on ss.id = i.stream_session_id
     where s.status = 'ok' and i.published_at is not null and src.kind <> 'treasury'
       and ($1 or i.published_at > $2::timestamptz - interval '1 day' * ${RETENTION_DAYS})
     order by i.published_at desc, s.id desc`,
    [backfill, new Date(now)],
  );
  return rows;
}

export async function computeMoves(db: Db, now = Date.now(), backfill = false) {
  // ponytail: windows close within 7 days, so older responses are only refetch savings; drop them to bound the table.
  await db.query(`delete from coingecko_cache where fetched_at < $1::timestamptz - interval '1 day' * ${RETENTION_DAYS}`, [new Date(now)]);
  const { rows } = await db.query<Asset>(
    `select meta->>'coingecko_id' as coin, meta#>>'{platforms,solana}' as mint, meta->>'solana_pool' as pool
     from entities where type = 'asset' and meta->>'coingecko_id' is not null`,
  );
  const assets = new Map(rows.map((asset) => [asset.coin, asset]));
  const signals = (await loadSignals(db, now, backfill)).map((signal) => ({ ...signal, origins: origins(signal) }));
  // Snapshot sectors on every pass, claim or not, so a later claim has a "before" to measure from.
  await captureCategories(db, now).catch((error) => console.error(`moves: categories: ${(error as Error).message}`));

  let saved = 0;
  const unavailable = new Set<string>();
  async function observed(key: string, load: () => Promise<PriceMove | null>) {
    if (unavailable.has(key)) return null;
    try {
      return await load();
    } catch (error) {
      // One bad series must not stop the pass; it is retried on the next one.
      if (!(error instanceof CoinGeckoError) || error.status !== 404) console.error(`moves: ${key}: ${(error as Error).message}`);
      unavailable.add(key);
      return null;
    }
  }

  for (const signal of signals) {
    const start = claimTime(signal);
    if (start === null || !signal.origins.size) continue;
    for (const { name, end } of elapsedWindows(signal.kind, start, now)) {
      const benchmarks = new Map<string, PriceMove | null>();
      for (const [target, origin] of signal.origins) {
        if (signal.saved.some((move) => move.target === target && move.window === name)) continue;
        const category = target.startsWith('cat:');
        const id = target.slice(target.indexOf(':') + 1);
        const asset = assets.get(id);
        // Without a pinned pool, a Solana token falls back to CoinGecko's aggregated price (benchmark BTC).
        const pool = category ? null : asset?.pool ?? null;
        const mint = pool ? (id === 'solana' ? SOL_MINT : asset?.mint ?? null) : null;

        const move = await observed(target, () => {
          if (category) return categoryMove(db, id, start, end);
          if (pool && mint) return poolMove(db, pool, mint, start, end, now);
          return coinMove(db, id, start, end, now);
        });
        if (!move) continue;

        const benchmarkId = benchmarkFor(target, !!mint);
        if (!benchmarks.has(benchmarkId)) {
          const solPool = benchmarkId === 'solana' ? assets.get('solana')?.pool : null;
          const onchain = solPool
            ? await observed(`pool:${solPool}`, () => poolMove(db, solPool, SOL_MINT, start, end, now))
            : null;
          benchmarks.set(benchmarkId, onchain ?? await observed(
            `coin:${benchmarkId}`, () => coinMove(db, benchmarkId, start, end, now),
          ));
        }
        const benchmark = benchmarks.get(benchmarkId);
        if (!benchmark) continue;

        // Classification may have replaced the tags while prices loaded; write only if an origin still stands.
        const direct = origin.linked || origin.tags.length > origin.macro.length;
        const { rowCount } = await db.query(
          `insert into signal_moves (signal_id, target, "window", start_price, end_price, pct_move, benchmark, benchmark_pct, data_source, via)
           select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
           where $11 or exists (select 1 from signal_markets where signal_id = $1 and target = any($12::text[]))
           on conflict (signal_id, target, "window") do nothing`,
          [signal.id, target, name, move.startPrice, move.endPrice, move.pct, benchmarkId, benchmark.pct,
            pool && mint ? `onchain:${pool}` : 'coins', direct ? null : origin.macro.join(', '), origin.linked, origin.tags],
        );
        saved += rowCount ?? 0;
      }
    }
  }
  return { signals: signals.filter(({ origins }) => origins.size).length, saved };
}
