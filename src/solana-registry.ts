import type { Db } from './db/pool.ts';
import { cachedMarketData, CoinGeckoError, jsonArray, jsonObject } from './market-data.ts';
import type { Coin } from './registry.ts';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const HOUR = 3_600_000;
const PAGE_SIZE = 250;

type SolanaAsset = { coin: Coin; mint?: string; pool?: string };

export function selectSolanaPool(mint: string, pools: unknown[]): string | undefined {
  let best: { address: string; liquidity: number } | undefined;
  const token = 'solana_' + mint;
  const quotes = ['solana_' + USDC_MINT, 'solana_' + SOL_MINT].filter((id) => id !== token);
  for (const row of pools) {
    const { attributes, relationships } = jsonObject(row);
    const { address, reserve_in_usd: reserve } = jsonObject(attributes);
    const { base_token: baseToken, quote_token: quoteToken } = jsonObject(relationships);
    const base = jsonObject(jsonObject(baseToken).data).id;
    const quote = jsonObject(jsonObject(quoteToken).data).id;
    const other = base === token ? quote : quote === token ? base : null;
    const liquidity = typeof reserve === 'string' ? Number(reserve) : NaN;
    if (typeof other !== 'string' || !quotes.includes(other) || typeof address !== 'string') continue;
    if (!Number.isFinite(liquidity) || liquidity <= 0) continue;
    if (!best || liquidity > best.liquidity || (liquidity === best.liquidity && address < best.address)) {
      best = { address, liquidity };
    }
  }
  return best?.address;
}

async function ecosystemCoins(db: Db): Promise<Coin[]> {
  const coins = new Map<string, Coin>();
  // ponytail: top 250 by market cap only; the long tail adds noisy aliases and hundreds of pool lookups.
  for (let page = 1; page <= 1; page++) {
    const path = `/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=${PAGE_SIZE}&page=${page}`;
    const rows = jsonArray(await cachedMarketData(db, path, HOUR));
    for (const row of rows) {
      const { id, symbol, name, market_cap_rank, image } = jsonObject(row);
      if (typeof id === 'string' && typeof symbol === 'string' && typeof name === 'string') {
        coins.set(id, { id, symbol, name, market_cap_rank: typeof market_cap_rank === 'number' ? market_cap_rank : null, image: typeof image === 'string' ? image : null });
      }
    }
    if (rows.length < PAGE_SIZE) break;
  }
  return [...coins.values()];
}

async function findPool(db: Db, mint: string): Promise<string | undefined> {
  // SOL's most active pools can list SOL against unrelated mints. Look up SOL/USDC
  // on both sides; the endpoint ranks the candidates by volume and liquidity together.
  const candidates = mint === SOL_MINT ? [SOL_MINT, USDC_MINT] : [mint];
  const pools: unknown[] = [];
  for (const candidate of candidates) {
    try {
      const path = `/onchain/networks/solana/tokens/${encodeURIComponent(candidate)}/pools`;
      pools.push(...jsonArray(jsonObject(await cachedMarketData(db, path, 24 * HOUR)).data));
    } catch (error) {
      if (!(error instanceof CoinGeckoError) || error.status !== 404) throw error;
    }
  }
  return selectSolanaPool(mint, pools);
}

export async function fetchSolanaAssets(db: Db, nativeSol: Coin | undefined): Promise<SolanaAsset[]> {
  const [coins, rawPlatforms, pinned] = await Promise.all([
    ecosystemCoins(db),
    cachedMarketData(db, '/coins/list?include_platform=true', 24 * HOUR),
    db.query<{ coin: string; mint: string | null; pool: string }>(
      `select meta->>'coingecko_id' as coin, meta#>>'{platforms,solana}' as mint, meta->>'solana_pool' as pool
       from entities where type = 'asset' and meta ? 'solana_pool'`,
    ),
  ]);
  if (nativeSol && !coins.some((coin) => coin.id === nativeSol.id)) coins.push(nativeSol);
  const mints = new Map<string, string>();
  for (const row of jsonArray(rawPlatforms)) {
    const { id, platforms } = jsonObject(row);
    const { solana } = jsonObject(platforms);
    if (typeof id === 'string' && typeof solana === 'string' && solana) mints.set(id, solana);
  }
  const pools = new Map(pinned.rows.flatMap(({ coin, mint, pool }) => {
    const address = coin === 'solana' ? SOL_MINT : mint;
    return address && pool ? [[address, pool] as const] : [];
  }));
  const pending = [...new Set(coins.map(({ id }) => id === 'solana' ? SOL_MINT : mints.get(id)))];
  const toPin = pending.filter((mint): mint is string => !!mint && !pools.has(mint)).values();
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (const mint of toPin) {
      // A failed lookup leaves the mint unpinned for the next seed rather than aborting this one.
      const pool = await findPool(db, mint).catch((error) => console.error(`seed: pool for ${mint}: ${(error as Error).message}`));
      if (pool) pools.set(mint, pool);
    }
  }));
  return coins.map((coin) => {
    const mint = mints.get(coin.id);
    const address = coin.id === 'solana' ? SOL_MINT : mint;
    return { coin, mint, pool: address ? pools.get(address) : undefined };
  });
}
