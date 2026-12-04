import type { Db } from './db/pool.ts';
import { cachedMarketData, jsonArray, jsonObject } from './market-data.ts';
import { HOUR, MINUTE, priceMove, type Point } from './move-math.ts';
import { CATEGORY_IDS } from './classify.ts';

const DAY = 24 * HOUR;
const SNAPSHOT = 15 * MINUTE;
const CACHE_HISTORY = 3650 * DAY;
const CATEGORY_PATH = '/coins/categories';

function parsePoints(rows: unknown[], time: (n: number) => number, column: number): Point[] {
  return rows.flatMap((row) => {
    if (!Array.isArray(row)) return [];
    const at: unknown = row[0];
    const price: unknown = row[column];
    if (typeof at !== 'number' || !Number.isFinite(at) || typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return [];
    return [{ at: time(at), price }];
  });
}

export function parseCoinPrices(payload: unknown): Point[] {
  return parsePoints(jsonArray(jsonObject(payload).prices), (n) => n, 1);
}

export function parseCandles(payload: unknown, period: number): Point[] {
  const attributes = jsonObject(jsonObject(jsonObject(payload).data).attributes);
  return parsePoints(jsonArray(attributes.ohlcv_list), (n) => n * 1000 + period, 4);
}

const floor = (ms: number, period: number) => Math.floor(ms / period) * period;
const seconds = (ms: number) => Math.floor(ms / 1000);

export async function coinMove(db: Db, coin: string, start: number, end: number, now: number) {
  const path = `/coins/${encodeURIComponent(coin)}/market_chart/range?vs_currency=usd`;
  if (now - start < DAY - 5 * MINUTE && end - start <= HOUR) {
    // Auto granularity gives five-minute samples only for the most recent day.
    const to = floor(now, 5 * MINUTE);
    const recent = await cachedMarketData(db, `${path}&from=${seconds(to - DAY)}&to=${seconds(to)}`, MINUTE);
    const move = priceMove(parseCoinPrices(recent), start, end, 5 * MINUTE);
    if (move) return move;
  }
  if (end - start < HOUR) return null;

  const points = (at: number) => {
    const day = floor(at, DAY);
    const from = day - HOUR;
    const to = Math.min(day + DAY, floor(now, HOUR));
    const ttl = to < now - 2 * DAY ? CACHE_HISTORY : 5 * MINUTE;
    return cachedMarketData(db, `${path}&from=${seconds(from)}&to=${seconds(to)}`, ttl).then(parseCoinPrices);
  };
  return priceMove([...await points(start), ...await points(end)], start, end, HOUR);
}

export async function poolMove(db: Db, pool: string, mint: string, start: number, end: number, now: number) {
  const path = `/onchain/networks/solana/pools/${encodeURIComponent(pool)}/ohlcv`;
  const points = (at: number, unit: 'minute' | 'hour') => {
    const period = unit === 'minute' ? MINUTE : HOUR;
    const bucket = unit === 'minute' ? SNAPSHOT : DAY;
    const to = Math.min(floor(at, bucket) + bucket, floor(now, period));
    const ttl = to < now - 2 * HOUR ? CACHE_HISTORY : MINUTE;
    const token = encodeURIComponent(mint);
    return cachedMarketData(db, `${path}/${unit}?currency=usd&token=${token}&before_timestamp=${seconds(to) - 1}&limit=30`, ttl)
      .then((payload) => parseCandles(payload, period));
  };
  if (end - start <= HOUR) {
    return priceMove([...await points(start, 'minute'), ...await points(end, 'minute')], start, end, 5 * MINUTE);
  }
  return priceMove([...await points(start, 'hour'), ...await points(end, 'hour')], start, end, HOUR);
}

// The full /coins/categories payload is large; keep it under one key and snapshot only the tracked categories.
export async function captureCategories(db: Db, now: number) {
  const key = `${CATEGORY_PATH}:${floor(now, SNAPSHOT)}`;
  if ((await db.query('select 1 from coingecko_cache where cache_key = $1', [key])).rowCount) return;
  const rows = jsonArray(await cachedMarketData(db, CATEGORY_PATH, SNAPSHOT));
  const tracked = rows.filter((row) => CATEGORY_IDS.includes(String(jsonObject(row).id) as (typeof CATEGORY_IDS)[number]));
  await db.query(
    'insert into coingecko_cache (cache_key, payload) values ($1, $2) on conflict (cache_key) do nothing',
    [key, JSON.stringify(tracked)],
  );
}

export async function categoryMove(db: Db, category: string, start: number, end: number) {
  const snapshots = await db.query<{ payload: unknown }>(
    `select payload from coingecko_cache
     where cache_key like '/coins/categories:%'
       and (fetched_at between $1 and $2 or fetched_at between $3 and $4)`,
    [new Date(start - SNAPSHOT), new Date(start + SNAPSHOT), new Date(end - SNAPSHOT), new Date(end + SNAPSHOT)],
  );
  const points = snapshots.rows.flatMap(({ payload }) => jsonArray(payload).flatMap((row) => {
    const { id, market_cap, updated_at } = jsonObject(row);
    if (id !== category || typeof market_cap !== 'number' || typeof updated_at !== 'string') return [];
    return [{ at: Date.parse(updated_at), price: market_cap }];
  }));
  return priceMove(points, start, end, SNAPSHOT);
}
