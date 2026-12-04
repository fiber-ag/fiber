import type { Db } from './db/pool.ts';
import { CoinGeckoError } from './market-data.ts';
import { benchmarkFor, claimTime, elapsedWindows, moveTargets, type MoveWindow } from './move-math.ts';
import { captureCategories, categoryMove, coinMove, poolMove } from './move-prices.ts';
import { SOL_MINT } from './solana-registry.ts';

type Signal = Parameters<typeof claimTime>[0] & {
  id: string;
  targets: string[];
  saved: { target: string; window: MoveWindow }[];
};
type Asset = { coin: string; mint: string | null; pool: string | null };
type PriceMove = NonNullable<Awaited<ReturnType<typeof coinMove>>>;

async function loadSignals(db: Db) {
  const { rows: [schema] } = await db.query<{ markets: boolean }>(
    `select to_regclass('signal_markets') is not null as markets`,
  );
  const classified = schema.markets
    ? 'union select sm.target from signal_markets sm where sm.signal_id = s.id'
    : '';
  const { rows } = await db.query<Signal>(
    `select s.id::text, s.quote, i.body, i.published_at, src.kind,
            array(
              select 'coin:' || (e.meta->>'coingecko_id')
              from signal_entities se join entities e on e.id = se.entity_id
              where se.signal_id = s.id and e.type = 'asset' and e.meta->>'coingecko_id' is not null
              ${classified}
            ) as targets,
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
     order by i.published_at desc, s.id desc`,
  );
  return rows;
}

export async function computeMoves(db: Db, now = Date.now()) {
  const { rows } = await db.query<Asset>(
    `select meta->>'coingecko_id' as coin, meta#>>'{platforms,solana}' as mint, meta->>'solana_pool' as pool
     from entities where type = 'asset' and meta->>'coingecko_id' is not null`,
  );
  const assets = new Map(rows.map((asset) => [asset.coin, asset]));
  const signals = (await loadSignals(db)).map((signal) => ({ ...signal, targets: moveTargets(signal.targets) }));
  if (signals.some(({ targets }) => targets.some((target) => target.startsWith('cat:')))) await captureCategories(db, now);

  let saved = 0;
  const unavailable = new Set<string>();
  async function observed(key: string, load: () => Promise<PriceMove | null>) {
    if (unavailable.has(key)) return null;
    try {
      return await load();
    } catch (error) {
      if (!(error instanceof CoinGeckoError) || error.status !== 404) throw error;
      unavailable.add(key);
      return null;
    }
  }

  for (const signal of signals) {
    const start = claimTime(signal);
    if (start === null || !signal.targets.length) continue;
    for (const { name, end } of elapsedWindows(signal.kind, start, now)) {
      const benchmarks = new Map<string, PriceMove | null>();
      for (const target of signal.targets) {
        if (signal.saved.some((move) => move.target === target && move.window === name)) continue;
        const category = target.startsWith('cat:');
        const id = target.slice(target.indexOf(':') + 1);
        const asset = assets.get(id);
        const mint = category || id === 'solana' ? null : asset?.mint;
        const pool = mint ? asset?.pool : null;
        if (mint && !pool) continue;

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

        const { rowCount } = await db.query(
          `insert into signal_moves (signal_id, target, "window", start_price, end_price, pct_move, benchmark, benchmark_pct, data_source)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           on conflict (signal_id, target, "window") do nothing`,
          [signal.id, target, name, move.startPrice, move.endPrice, move.pct, benchmarkId, benchmark.pct, pool ? `onchain:${pool}` : 'coins'],
        );
        saved += rowCount ?? 0;
      }
    }
  }
  return { signals: signals.filter(({ targets }) => targets.length).length, saved };
}
