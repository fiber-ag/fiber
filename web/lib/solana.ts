import "server-only";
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

export type PinnedSolanaAsset = {
  id: string;
  name: string;
  symbol: string;
  mint: string;
  pool: string;
  image: string | null;
  rank: number | null;
  claimCount: number;
};

export type RelatedClaimRow = {
  id: string;
  statement: string;
  stance: string | null;
  createdAt: string;
  speaker: string | null;
};

export type SolanaHubData = {
  sectors: SectorSnapshot[];
  pinnedAssets: PinnedSolanaAsset[];
};

const SOL_MINT = "So11111111111111111111111111111111111111112";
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

async function loadPinnedAssets(): Promise<PinnedSolanaAsset[]> {
  const { rows } = await pool.query<{
    id: string;
    name: string;
    symbol: string;
    mint: string;
    pool: string;
    image: string | null;
    rank: number | null;
    claim_count: string;
  }>(
    `select e.id,
            e.name,
            upper(coalesce(e.meta->>'symbol', e.name)) as symbol,
            coalesce(nullif(e.meta#>>'{platforms,solana}', ''), case when e.meta->>'coingecko_id' = 'solana' then $1 else '' end) as mint,
            e.meta->>'solana_pool' as pool,
            coalesce(e.meta->>'image', ei.image_url) as image,
            (e.meta->>'market_cap_rank')::int as rank,
            count(distinct c.id)::text as claim_count
     from entities e
     left join entity_images ei on ei.entity_id = e.id
     left join edges ed
       on ed.dst_id = e.id and ed.dst_kind = 'entity' and ed.src_kind = 'claim'
      and ed.rel = 'about' and ed.retracted_at is null
     left join claims c on c.id::text = ed.src_id and c.status = 'live'
     where e.type = 'asset' and e.meta ? 'solana_pool'
     group by e.id, ei.image_url
     order by count(distinct c.id) desc, (e.meta->>'market_cap_rank')::int nulls last
     limit 24`,
    [SOL_MINT],
  );
  return rows
    .filter((r) => r.mint && r.pool)
    .map((r) => ({
      id: r.id,
      name: r.name,
      symbol: r.symbol,
      mint: r.mint,
      pool: r.pool,
      image: r.image,
      rank: r.rank,
      claimCount: Number(r.claim_count),
    }));
}

export async function getSolanaHubData(): Promise<SolanaHubData> {
  const [sectors, pinnedAssets] = await Promise.all([
    loadSectors().catch(() => []),
    loadPinnedAssets().catch(() => []),
  ]);
  return { sectors, pinnedAssets };
}

export type MintInspectionResult = {
  inspection: SolanaTokenInspection;
  entityId: string | null;
  relatedClaims: RelatedClaimRow[];
};

async function findRelatedClaims(mint: string): Promise<{ entityId: string | null; claims: RelatedClaimRow[] }> {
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

  const { rows } = await pool.query<{
    id: string;
    statement: string;
    stance: string | null;
    created_at: string;
    speaker: string | null;
  }>(
    `select c.id::text,
            c.statement,
            c.stance,
            c.created_at::text,
            (select p.name from edges pe join entities p on p.id = pe.src_id
             where pe.dst_id = c.id::text and pe.dst_kind = 'claim' and pe.src_kind = 'entity'
               and pe.rel = 'voices' and pe.retracted_at is null
             limit 1) as speaker
     from edges e
     join claims c on c.id::text = e.src_id
     where e.dst_id = $1 and e.dst_kind = 'entity' and e.src_kind = 'claim'
       and e.rel = 'about' and e.retracted_at is null and c.status = 'live'
     order by c.created_at desc
     limit 8`,
    [entityId],
  );
  return {
    entityId,
    claims: rows.map((r) => ({
      id: r.id,
      statement: r.statement,
      stance: r.stance,
      createdAt: r.created_at,
      speaker: r.speaker,
    })),
  };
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
