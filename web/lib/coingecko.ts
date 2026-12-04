import "server-only";
import { pool } from "./db.ts";

/** The CoinGecko stats the terminal's details panel shows. */
export type TokenStats = {
  id: string;
  name: string;
  price: number | null;
  change24h: number | null;
  volume24h: number | null;
  marketCap: number | null;
  fdv: number | null;
  rank: number | null;
};

const demo = () => process.env.COINGECKO_API_PLAN === "demo";

/** The registry asset a ticker names; where two share one, the higher market cap wins. */
export async function coinId(symbol: string): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `select meta->>'coingecko_id' as id from entities
     where type = 'asset' and upper(meta->>'symbol') = $1 and meta->>'coingecko_id' is not null
     order by (meta->>'market_cap_rank')::int nulls last limit 1`,
    [symbol],
  );
  return rows[0]?.id ?? null;
}

/** Same cache table and key scheme as the pipeline's cachedMarketData; a failed refresh serves the stale copy. */
export async function cached(path: string, ttlMs: number): Promise<unknown> {
  const { rows } = await pool.query<{ payload: unknown; fresh: boolean }>(
    `select payload, fetched_at >= $2 as fresh from coingecko_cache where cache_key = $1`,
    [path, new Date(Date.now() - ttlMs)],
  );
  if (rows[0]?.fresh) return rows[0].payload;
  const key = process.env.COINGECKO_API_KEY;
  try {
    if (!key) throw new Error("COINGECKO_API_KEY is not set");
    const res = await fetch(`${demo() ? "https://api.coingecko.com/api/v3" : "https://pro-api.coingecko.com/api/v3"}${path}`, {
      headers: { [demo() ? "x-cg-demo-api-key" : "x-cg-pro-api-key"]: key },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`coingecko ${res.status}`);
    const payload: unknown = await res.json();
    await pool.query(
      `insert into coingecko_cache (cache_key, payload) values ($1, $2)
       on conflict (cache_key) do update set payload = excluded.payload, fetched_at = now()`,
      [path, JSON.stringify(payload)],
    );
    return payload;
  } catch (err) {
    if (rows[0]) return rows[0].payload;
    throw err;
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export async function tokenStats(symbol: string): Promise<TokenStats | null> {
  const id = await coinId(symbol);
  if (!id) return null;
  const rows = await cached(`/coins/markets?vs_currency=usd&ids=${encodeURIComponent(id)}`, 60_000);
  const c = Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
  if (!c) return null;
  return {
    id,
    name: typeof c.name === "string" ? c.name : symbol,
    price: num(c.current_price),
    change24h: num(c.price_change_percentage_24h),
    volume24h: num(c.total_volume),
    marketCap: num(c.market_cap),
    fdv: num(c.fully_diluted_valuation),
    rank: num(c.market_cap_rank),
  };
}

export type Ticker = { id: string; symbol: string; name: string; image: string | null; price: number; change24h: number | null };

/** The top coins by market cap with price and 24h change, for the front page strip and story chips. */
export async function marketBoard(): Promise<Ticker[]> {
  const rows = await cached("/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1", 60_000);
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r: Record<string, unknown>) => {
    const price = num(r.current_price);
    if (typeof r.id !== "string" || typeof r.symbol !== "string" || price === null) return [];
    return [{ id: r.id, symbol: r.symbol.toUpperCase(), name: String(r.name ?? r.symbol), image: typeof r.image === "string" ? r.image : null, price, change24h: num(r.price_change_percentage_24h) }];
  });
}
