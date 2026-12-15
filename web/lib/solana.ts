import "server-only";
import { loadAssets, SOL_MINT, type MarketAsset } from "./market-assets.ts";
import { stockListings } from "./company-markets.ts";
import { cached } from "./coingecko.ts";
import { pool } from "./db.ts";
import {
  isSolanaAddress,
  parseSectorSnapshots,
  parseSolanaPools,
  parseSolanaTokenInspection,
  type SectorSnapshot,
  type SolanaTokenInspection,
} from "./solana-parse.ts";

export type RelatedClaimRow = {
  id: string;
  statement: string;
  stance: string | null;
  createdAt: string;
  subject: string;
  speaker: string | null;
};

export type SolanaHubData = {
  sectors: SectorSnapshot[];
  assets: MarketAsset[];
};

const FIVE_MIN = 5 * 60_000;
const FIFTEEN_MIN = 15 * 60_000;
const ONE_MIN = 60_000;

async function loadSectors(): Promise<SectorSnapshot[]> {
  const { rows } = await pool.query<{ payload: unknown }>(
    `select payload from coingecko_cache
     where cache_key like '/coins/categories%'
     order by fetched_at desc limit 1`,
  );
  if (rows[0]?.payload) {
    const parsed = parseSectorSnapshots(rows[0].payload);
    if (parsed.length > 0) return parsed;
  }
  try {
    const fresh = await cached("/coins/categories", FIFTEEN_MIN);
    return parseSectorSnapshots(fresh);
  } catch {
    return [];
  }
}

export async function getSolanaHubData(): Promise<SolanaHubData> {
  const [sectors, assets] = await Promise.all([
    loadSectors().catch(() => []),
    loadAssets(pool),
  ]);
  return { sectors, assets };
}

export type MintInspectionResult = {
  inspection: SolanaTokenInspection;
  entityId: string | null;
  relatedClaims: RelatedClaimRow[];
};

export async function findRelatedClaims(mint: string): Promise<{ entityId: string | null; claims: RelatedClaimRow[] }> {
  const { rows: entities } = await pool.query<{ id: string }>(
    `select id from entities
     where type = 'asset'
       and (meta#>>'{platforms,solana}' = $1
            or ($1 = $2 and meta->>'coingecko_id' = 'solana'))
     order by (meta#>>'{platforms,solana}' = $1) desc, (meta->>'market_cap_rank')::int nulls last
     limit 1`,
    [mint, SOL_MINT],
  );
  const entityId = entities[0]?.id ?? null;
  if (!entityId) return { entityId: null, claims: [] };

  const listing = (await stockListings()).find(stock => stock.mint === mint);
  const ids = [...new Set([entityId, listing?.company ?? entityId])];
  const { rows } = await pool.query<RelatedClaimRow>(`
    select c.id::text, c.statement, c.stance, c.first_said_at::text as "createdAt",
      string_agg(distinct subject.name, ' · ' order by subject.name) as subject,
      (select p.name from edges pe join entities p on p.id = pe.src_id
       where pe.dst_id = c.id::text and pe.dst_kind = 'claim' and pe.src_kind = 'entity'
         and pe.rel = 'voices' and pe.retracted_at is null
       order by (p.type = 'person') desc, pe.id limit 1) as speaker
    from edges e join claims c on c.id::text = e.src_id join entities subject on subject.id = e.dst_id
    where e.dst_id = any($1::text[]) and e.dst_kind = 'entity' and e.src_kind = 'claim'
      and e.rel = 'about' and e.retracted_at is null and c.status = 'live'
    group by c.id order by c.first_said_at desc, c.id desc limit 8`, [ids]);
  return { entityId: listing?.company ?? entityId, claims: rows };
}

export async function inspectSolanaMint(rawMint: string): Promise<MintInspectionResult | null> {
  const mint = rawMint.trim();
  if (!isSolanaAddress(mint)) throw new Error("invalid solana mint address");

  const encoded = encodeURIComponent(mint);
  const [tokenPayload, infoPayload, poolsPayload] = await Promise.all([
    cached(`/onchain/networks/solana/tokens/${encoded}`, ONE_MIN).catch(() => null),
    cached(`/onchain/networks/solana/tokens/${encoded}/info`, FIVE_MIN).catch(() => null),
    cached(`/onchain/networks/solana/tokens/${encoded}/pools`, ONE_MIN).catch(() => null),
  ]);

  const topPool = parseSolanaPools(poolsPayload)[0]?.address ?? null;
  const tradesPayload = topPool
    ? await cached(`/onchain/networks/solana/pools/${encodeURIComponent(topPool)}/trades`, ONE_MIN).catch(() => null)
    : null;

  const inspection = parseSolanaTokenInspection(mint, tokenPayload, infoPayload, poolsPayload, tradesPayload);
  if (!inspection) return null;

  const related = await findRelatedClaims(mint).catch(() => ({ entityId: null, claims: [] }));
  return {
    inspection,
    entityId: related.entityId,
    relatedClaims: related.claims,
  };
}
