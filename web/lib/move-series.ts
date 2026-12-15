import type pg from "pg";

/** A USD price at a moment, in ms since the epoch. */
export type PricePoint = { at: number; price: number };

/**
 * A story move's price path over the window it was measured on, from the story opening to when the move was computed,
 * oldest first. The measured move supplies the two endpoints when cached history exists inside the window.
 */
export type MoveSeries = { from: number; to: number; points: PricePoint[] };

/** The most points a series carries; a longer window keeps the last price in each interior slice, reserving two points for the endpoints. */
const POINTS = 120;
const FINEST = 5 * 60_000;
/** One cached payload per twelve hours of its end: every range the pipeline reads spans a day or more, so they still overlap. */
const SLOT = 12 * 3_600_000;
/** priceSource in src/moves.ts reads Solana's own pool against the wrapped SOL mint; the registry carries no mint for it. */
const SOL_MINT = "So11111111111111111111111111111111111111112";

/**
 * Per move of the story, its window and the prices cached for it: a coin's CoinGecko market_chart prices, a pool's
 * GeckoTerminal candle closes (at the candle's end) for the asset's own mint, all in USD. Only payloads fetched after the
 * story opened can hold a price inside it, which bounds the scan, and the overlapping day ranges the move jobs cache are
 * thinned to one per slot before their prices are read.
 */
const STORY_WINDOWS = `
  select m.target, m.target as instrument, m.start_price, m.end_price, m.data_source,
         s.opened_at as t0, m.computed_at as t1
  from story_moves m join stories s on s.id = m.story_id
  where m.story_id = $1 and m.target like 'coin:%' and m.computed_at > s.opened_at`;

const CLAIM_WINDOWS = `
  select m.target || '/' || m."window" as target, m.target as instrument,
         m.start_price, m.end_price, m.data_source, c.first_said_at as t0,
         c.first_said_at + case m."window" when '15m' then interval '15 minutes'
           when '1h' then interval '1 hour' when '24h' then interval '24 hours' when '7d' then interval '168 hours' end as t1
  from claim_moves m join claims c on c.id = m.claim_id
  where m.claim_id = $1 and m.target like 'coin:%' and m."window" in ('15m','1h','24h','7d')
    and m.start_price > 0 and m.end_price > 0`;

const seriesQuery = (windows: typeof STORY_WINDOWS | typeof CLAIM_WINDOWS) => `
  with windows as (${windows}), m as (
    select w.target, w.start_price, w.end_price, w.t0,
      extract(epoch from w.t0) * 1000 as from_ms, extract(epoch from w.t1) * 1000 as to_ms,
      greatest(${FINEST}, extract(epoch from w.t1 - w.t0) * 1000 / ${POINTS - 2}) as slice,
      substr(w.instrument, 6) as coin,
      case when w.data_source like 'onchain:%' then substr(w.data_source, 9) end as pool,
      case when w.instrument = 'coin:solana' then $2 else (select e.meta#>>'{platforms,solana}' from entities e
        where e.type = 'asset' and e.meta->>'coingecko_id' = substr(w.instrument, 6) order by e.id limit 1) end as mint
    from windows w
  ), cached as (
    select m.target, c.cache_key, c.payload, m.pool is not null as candles,
      least(coalesce(substring(c.cache_key from '[?&](?:to|before_timestamp)=(\\d+)')::float8, 'infinity'), extract(epoch from c.fetched_at)) * 1000 as end_ms
    from m join coingecko_cache c on c.fetched_at >= m.t0 and case when m.pool is null
      then starts_with(c.cache_key, '/coins/' || m.coin || '/market_chart?') or starts_with(c.cache_key, '/coins/' || m.coin || '/market_chart/range?')
      else starts_with(c.cache_key, '/onchain/networks/solana/pools/' || m.pool || '/ohlcv/') and strpos(c.cache_key, 'token=' || m.mint) > 0 end
    where strpos(c.cache_key, 'currency=usd') > 0
  ), picked as (
    select distinct on (c.target, case when c.cache_key ~ '[?&]days=' then c.cache_key else floor(c.end_ms / ${SLOT})::text end)
      c.target, c.payload, c.candles,
      case when c.candles then coalesce(substring(c.cache_key from '[?&]aggregate=(\\d+)')::int, 1)
        * case substring(c.cache_key from '/ohlcv/(minute|hour|day)') when 'minute' then 60000 when 'hour' then 3600000 else 86400000 end end as period
    from cached c join m on m.target = c.target
    where c.end_ms >= m.from_ms
    order by c.target, case when c.cache_key ~ '[?&]days=' then c.cache_key else floor(c.end_ms / ${SLOT})::text end,
      c.cache_key like '%/ohlcv/minute%', c.end_ms desc
  ), list as (
    select p.target, p.candles, p.period,
      case when p.candles then p.payload#>'{data,attributes,ohlcv_list}' else p.payload->'prices' end as rows
    from picked p
  ), points as (
    select l.target, (x->>0)::float8 * case when l.candles then 1000 else 1 end + coalesce(l.period, 0) as at,
      (x->>(case when l.candles then 4 else 1 end))::float8 as price
    from list l cross join lateral jsonb_array_elements(case when jsonb_typeof(l.rows) = 'array' then l.rows else '[]' end) x
    where jsonb_typeof(x->0) = 'number' and jsonb_typeof(x->(case when l.candles then 4 else 1 end)) = 'number'
  )
  select m.target, m.start_price::float8, m.end_price::float8, m.from_ms::float8 as from_ms, m.to_ms::float8 as to_ms, coalesce((
    select json_agg(json_build_array(b.at, b.price) order by b.at) from (
      select distinct on (floor((p.at - m.from_ms) / m.slice)) p.at, p.price from points p
      where p.target = m.target and p.at > m.from_ms and p.at < m.to_ms and p.price > 0
      order by floor((p.at - m.from_ms) / m.slice), p.at desc) b), '[]') as points
  from m`;

/** Each move's series for one story, by target; a move with no window (computed before the story opened) has none. */
export async function storySeries(db: pg.Pool, storyId: string): Promise<Map<string, MoveSeries>> {
  return readSeries(db, STORY_WINDOWS, storyId);
}

export function claimSeries(db: pg.Pool, claimId: string) {
  return readSeries(db, CLAIM_WINDOWS, claimId);
}

async function readSeries(db: pg.Pool, windows: typeof STORY_WINDOWS | typeof CLAIM_WINDOWS, id: string): Promise<Map<string, MoveSeries>> {
  const { rows } = await db.query(seriesQuery(windows), [id, SOL_MINT]);
  return new Map(rows.map((r) => {
    const { from_ms: from, to_ms: to } = r;
    const points = parsePoints(r.points, from, to);
    if (points.length || windows === CLAIM_WINDOWS) {
      points.unshift({ at: from, price: r.start_price });
      points.push({ at: to, price: r.end_price });
    }
    return [r.target as string, { from, to, points }];
  }));
}

/** [at, price] pairs as points inside [from, to], oldest first and one per moment; anything malformed is left out. */
export function parsePoints(raw: unknown, from: number, to: number): PricePoint[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<number, number>();
  for (const p of raw) {
    if (!Array.isArray(p)) continue;
    const [at, price] = p;
    if (typeof at === "number" && typeof price === "number" && Number.isFinite(at) && price > 0 && price < Infinity && at >= from && at <= to) out.set(at, price);
  }
  return [...out].sort((a, b) => a[0] - b[0]).map(([at, price]) => ({ at, price }));
}

/**
 * The series drawn in a `width` by `height` box: time across the whole window, price between the lowest and highest
 * point. A gap over three times the usual step (and at least two hours) breaks the line instead of bridging it, so
 * a stretch with nothing cached never reads as a straight move; a lone point is a run of one.
 */
export function chartRuns(s: MoveSeries, width: number, height: number): [number, number][][] {
  const { points: pts, from, to } = s;
  if (!pts.length || to <= from) return [];
  const lo = Math.min(...pts.map((p) => p.price));
  const hi = Math.max(...pts.map((p) => p.price));
  const x = (at: number) => ((at - from) / (to - from)) * width;
  const y = (price: number) => (hi === lo ? height / 2 : (1 - (price - lo) / (hi - lo)) * height);
  const steps = pts.slice(1).map((p, i) => p.at - pts[i].at).sort((a, b) => a - b);
  const gap = Math.max(3 * (steps[Math.floor(steps.length / 2)] ?? 0), 2 * 3_600_000);
  const runs: [number, number][][] = [];
  pts.forEach((p, i) => {
    const xy: [number, number] = [x(p.at), y(p.price)];
    if (i && p.at - pts[i - 1].at <= gap) runs[runs.length - 1].push(xy);
    else runs.push([xy]);
  });
  return runs;
}
