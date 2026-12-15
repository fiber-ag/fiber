export type SolanaPoolSummary = {
  address: string;
  name: string;
  dex: string;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  priceUsd: number | null;
  priceChange24h: number | null;
  buys24h: number | null;
  sells24h: number | null;
  buyers24h: number | null;
  sellers24h: number | null;
};

export type SolanaTradeSummary = {
  txHash: string;
  kind: "buy" | "sell";
  volumeUsd: number;
  priceUsd: number | null;
  timestamp: string;
};

export type TradeFlowSummary = {
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  buyCount: number;
  sellCount: number;
  buySharePct: number | null;
};

export type SolanaTokenInspection = {
  mint: string;
  name: string;
  symbol: string;
  image: string | null;
  priceUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  gtScore: number | null;
  holdersCount: number | null;
  top10HoldersPct: number | null;
  pools: SolanaPoolSummary[];
  recentTrades: SolanaTradeSummary[];
  tradeFlow: TradeFlowSummary;
};

export type SectorSnapshot = {
  id: string;
  name: string;
  marketCap: number | null;
  change24h: number | null;
  volume24h: number | null;
  updatedAt: string | null;
};

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isSolanaAddress(value: string): boolean {
  return BASE58_ADDRESS.test(value.trim());
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function parseSolanaPools(payload: unknown): SolanaPoolSummary[] {
  const rows = arr(rec(payload).data);
  const pools: SolanaPoolSummary[] = [];
  for (const row of rows) {
    const item = rec(row);
    const attrs = rec(item.attributes);
    const rels = rec(item.relationships);
    const address = str(attrs.address);
    if (!address) continue;
    const h24Tx = rec(rec(attrs.transactions).h24);
    const dexId = str(rec(rec(rels.dex).data).id) ?? "solana-dex";
    pools.push({
      address,
      name: str(attrs.name) ?? address.slice(0, 8),
      dex: dexId,
      reserveUsd: num(attrs.reserve_in_usd),
      volume24hUsd: num(rec(attrs.volume_usd).h24),
      priceUsd: num(attrs.base_token_price_usd),
      priceChange24h: num(rec(attrs.price_change_percentage).h24),
      buys24h: num(h24Tx.buys),
      sells24h: num(h24Tx.sells),
      buyers24h: num(h24Tx.buyers),
      sellers24h: num(h24Tx.sellers),
    });
  }
  return pools.sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0));
}

export function parseSolanaTrades(payload: unknown): SolanaTradeSummary[] {
  const rows = arr(rec(payload).data);
  const trades: SolanaTradeSummary[] = [];
  for (const row of rows) {
    const attrs = rec(rec(row).attributes);
    const kind = attrs.kind === "buy" || attrs.kind === "sell" ? attrs.kind : null;
    const volumeUsd = num(attrs.volume_in_usd);
    const txHash = str(attrs.tx_hash);
    const timestamp = str(attrs.block_timestamp);
    if (!kind || volumeUsd === null || !txHash || !timestamp) continue;
    const priceUsd = kind === "buy" ? num(attrs.price_to_in_usd) : num(attrs.price_from_in_usd);
    trades.push({ txHash, kind, volumeUsd, priceUsd, timestamp });
  }
  return trades;
}

export function aggregateTradeFlow(trades: readonly SolanaTradeSummary[]): TradeFlowSummary {
  let buyVolumeUsd = 0;
  let sellVolumeUsd = 0;
  let buyCount = 0;
  let sellCount = 0;
  for (const t of trades) {
    if (t.kind === "buy") {
      buyVolumeUsd += t.volumeUsd;
      buyCount += 1;
    } else {
      sellVolumeUsd += t.volumeUsd;
      sellCount += 1;
    }
  }
  const total = buyVolumeUsd + sellVolumeUsd;
  return {
    buyVolumeUsd,
    sellVolumeUsd,
    buyCount,
    sellCount,
    buySharePct: total > 0 ? (buyVolumeUsd / total) * 100 : null,
  };
}

export function parseSolanaTokenInspection(
  mint: string,
  tokenPayload: unknown,
  infoPayload: unknown,
  poolsPayload: unknown,
  tradesPayload: unknown,
): SolanaTokenInspection | null {
  const tokenAttrs = rec(rec(rec(tokenPayload).data).attributes);
  const infoAttrs = rec(rec(rec(infoPayload).data).attributes);
  const pools = parseSolanaPools(poolsPayload);
  const recentTrades = parseSolanaTrades(tradesPayload);
  const name = str(tokenAttrs.name) ?? str(infoAttrs.name);
  const symbol = str(tokenAttrs.symbol) ?? str(infoAttrs.symbol);
  if (!name && !symbol && pools.length === 0) return null;

  const holders = rec(infoAttrs.holders);
  const distribution = rec(holders.distribution_percentage);
  return {
    mint,
    name: name ?? symbol ?? mint.slice(0, 8),
    symbol: (symbol ?? "SPL").toUpperCase(),
    image: str(tokenAttrs.image_url) ?? str(infoAttrs.image_url),
    priceUsd: num(tokenAttrs.price_usd) ?? pools[0]?.priceUsd ?? null,
    fdvUsd: num(tokenAttrs.fdv_usd),
    marketCapUsd: num(tokenAttrs.market_cap_usd),
    volume24hUsd: num(rec(tokenAttrs.volume_usd).h24) ?? pools[0]?.volume24hUsd ?? null,
    gtScore: num(infoAttrs.gt_score),
    holdersCount: num(holders.count),
    top10HoldersPct: num(distribution.top_10),
    pools: pools.slice(0, 5),
    recentTrades: recentTrades.slice(0, 15),
    tradeFlow: aggregateTradeFlow(recentTrades),
  };
}

export const TRACKED_SOLANA_SECTORS = [
  "solana-ecosystem",
  "solana-meme-coins",
  "artificial-intelligence",
  "depin",
  "real-world-assets-rwa",
  "decentralized-finance-defi",
] as const;

export function parseSectorSnapshots(payload: unknown): SectorSnapshot[] {
  const tracked = new Set<string>(TRACKED_SOLANA_SECTORS);
  const out: SectorSnapshot[] = [];
  for (const row of arr(payload)) {
    const r = rec(row);
    const id = str(r.id);
    if (!id || !tracked.has(id)) continue;
    out.push({
      id,
      name: str(r.name) ?? id,
      marketCap: num(r.market_cap),
      change24h: num(r.market_cap_change_24h),
      volume24h: num(r.volume_24h),
      updatedAt: str(r.updated_at),
    });
  }
  const order = new Map<string, number>(TRACKED_SOLANA_SECTORS.map((id, i) => [id, i]));
  return out.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
}
