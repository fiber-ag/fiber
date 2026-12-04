import { setTimeout } from 'node:timers/promises';
import type { Db } from './db/pool.ts';

export class CoinGeckoError extends Error {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`CoinGecko HTTP ${status} for ${path}`);
    this.status = status;
  }
}

export async function cachedMarketData(db: Db, path: string, ttl: number, cacheKey = path): Promise<unknown> {
  const cached = await db.query<{ payload: unknown }>(
    'select payload from coingecko_cache where cache_key = $1 and fetched_at >= $2',
    [cacheKey, new Date(Date.now() - ttl)],
  );
  if (cached.rows.length) return cached.rows[0].payload;

  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error('COINGECKO_API_KEY is not set');
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://pro-api.coingecko.com/api/v3${path}`, {
      headers: { 'x-cg-pro-api-key': key },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      const payload: unknown = await res.json();
      await db.query(
        `insert into coingecko_cache (cache_key, payload) values ($1, $2)
         on conflict (cache_key) do update set payload = excluded.payload, fetched_at = excluded.fetched_at`,
        [cacheKey, JSON.stringify(payload)],
      );
      return payload;
    }
    if (attempt >= 3 || (res.status !== 429 && res.status < 500)) throw new CoinGeckoError(res.status, path);
    await res.body?.cancel();
    const retryAfter = Number(res.headers.get('retry-after'));
    await setTimeout(retryAfter > 0 ? retryAfter * 1000 : res.status === 429 ? 60_000 : 1000 * 2 ** attempt);
  }
}

export function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : {};
}

export function jsonArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a CoinGecko array');
  return value;
}
