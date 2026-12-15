import "server-only";
import { cached, coinId } from "./coingecko.ts";
import { pool as db } from "./db.ts";
import { MIN_VOLUME_USD, bucketPrices, pickPool, settled, type Market, type PoolCandidate } from "./market.ts";
import type { Candle } from "./quant.ts";
import { INTERVALS, type Interval } from "./terminal.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * CoinGecko asset-platform id to GeckoTerminal network id, in the order pools are tried.
 * Solana first: it is the chain the product is built around, and its pools are deep for majors.
 */
const NETWORKS: [platform: string, network: string][] = [
  ["solana", "solana"],
  ["ethereum", "eth"],
  ["base", "base"],
  ["binance-smart-chain", "bsc"],
  ["arbitrum-one", "arbitrum"],
  ["hyperevm", "hyperevm"],
  ["polygon-pos", "polygon_pos"],
  ["avalanche", "avax"],
  ["optimistic-ethereum", "optimism"],
  ["sui", "sui-network"],
  ["tron", "tron"],
];
/** Networks probed per coin; each probe is a CoinGecko call, so stop once a deep pool turns up. */
const MAX_PROBES = 3;

/** Native coins have no contract address; they chart from the wrapped token that trades on-chain. */
const WRAPPED: Record<string, string> = { bitcoin: "wrapped-bitcoin", ethereum: "weth", solana: "wrapped-solana", binancecoin: "wbnb", "avalanche-2": "wrapped-avax" };

/** GeckoTerminal OHLCV timeframe and aggregate for each chart interval. */
const ONCHAIN: Record<Interval, [timeframe: "minute" | "hour" | "day", aggregate: number, ttlMs: number]> = {
  "1m": ["minute", 1, 15_000],
  "15m": ["minute", 15, 60_000],
  "1h": ["hour", 1, 120_000],
  "4h": ["hour", 4, 300_000],
  "1d": ["day", 1, 600_000],
};

/** market_chart granularity is set by `days`: 1 day gives 5-minute points, up to 90 hourly, beyond that daily. */
const COIN_DAYS: Record<Interval, number> = { "1m": 1, "15m": 1, "1h": 30, "4h": 90, "1d": 400 };

type Row = Record<string, unknown>;
const obj = (v: unknown): Row => (v && typeof v === "object" ? (v as Row) : {});

async function platforms(coin: string): Promise<Record<string, string>> {
  const list = await cached("/coins/list?include_platform=true", DAY);
  const hit = Array.isArray(list) ? list.find((c) => obj(c).id === coin) : undefined;
  return Object.fromEntries(Object.entries(obj(obj(hit).platforms)).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}

async function poolsOn(network: string, address: string): Promise<PoolCandidate[]> {
  const res = await cached(`/onchain/networks/${network}/tokens/${encodeURIComponent(address)}/pools?page=1`, DAY);
  const data = obj(res).data;
  if (!Array.isArray(data)) return [];
  return data.slice(0, 5).map((p) => {
    const a = obj(obj(p).attributes);
    const rel = obj(obj(p).relationships);
    const base = String(obj(obj(rel.base_token).data).id ?? "");
    return {
      network,
      pool: String(a.address),
      side: base.toLowerCase() === `${network}_${address}`.toLowerCase() ? "base" : "quote",
      name: String(a.name ?? ""),
      dex: String(obj(obj(rel.dex).data).id ?? ""),
      liquidity: Number(a.reserve_in_usd) || 0,
      volume24h: Number(obj(a.volume_usd).h24) || 0,
    };
  });
}

const resolved = new Map<string, { market: Market | null; at: number }>();

/** The CoinGecko market a ticker charts from; null when the registry has no CoinGecko id for it. */
export async function resolveMarket(symbol: string): Promise<Market | null> {
  const hit = resolved.get(symbol);
  if (hit && Date.now() - hit.at < HOUR) return hit.market;
  const id = await coinId(symbol);
  let market: Market | null = id ? { kind: "coin", coinId: id } : null;
  if (id) {
    // The pipeline already picked a Solana pool for registry assets; trust it before probing.
    const { rows } = await db.query<{ pool: string | null }>(`select meta->>'solana_pool' as pool from entities where id = $1`, [`cg:${id}`]);
    const known = rows[0]?.pool;
    const plats = await platforms(WRAPPED[id] ?? id);
    const candidates: PoolCandidate[] = [];
    if (known && plats.solana) candidates.push(...(await poolsOn("solana", plats.solana)).filter((p) => p.pool === known));
    if (!settled(candidates)) {
      let probes = 0;
      for (const [platform, network] of NETWORKS) {
        const address = plats[platform];
        if (!address || probes >= MAX_PROBES) continue;
        probes++;
        candidates.push(...(await poolsOn(network, address)));
        if (settled(candidates)) break;
      }
    }
    const best = pickPool(candidates);
    if (best && best.volume24h >= MIN_VOLUME_USD) market = { kind: "pool", coinId: id, ...best };
  }
  resolved.set(symbol, { market, at: Date.now() });
  return market;
}

/** Up to `limit` candles, oldest first: pool OHLCV for a pool market, bucketed price points for a coin. */
export async function candles(market: Market, interval: Interval, limit: number): Promise<Candle[]> {
  if (market.kind === "pool") {
    const [timeframe, aggregate, ttl] = ONCHAIN[interval];
    const res = await cached(
      `/onchain/networks/${market.network}/pools/${market.pool}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}&currency=usd&token=${market.side}`,
      ttl,
    );
    const list = obj(obj(obj(res).data).attributes).ohlcv_list;
    if (!Array.isArray(list)) return [];
    return list
      .map((k): Candle => ({ t: Number(k[0]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]), v: Number(k[5]) }))
      .sort((a, b) => a.t - b.t);
  }
  const days = COIN_DAYS[interval];
  const res = await cached(`/coins/${market.coinId}/market_chart?vs_currency=usd&days=${days}`, days === 1 ? 60_000 : 600_000);
  const prices = obj(res).prices;
  const points = Array.isArray(prices) ? prices.filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2) : [];
  return bucketPrices(points, INTERVALS.find((i) => i.id === interval)!.ms).slice(-limit);
}
