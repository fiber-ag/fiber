import type pg from "pg";
import { isSolanaAddress } from "./solana-parse.ts";

export const SOL_MINT = "So11111111111111111111111111111111111111112";

export type MarketAsset = {
  id: string;
  name: string;
  symbol: string;
  mint: string | null;
  image: string | null;
  claimCount: number;
};

export async function loadAssets(pool: pg.Pool): Promise<MarketAsset[]> {
  const { rows } = await pool.query<MarketAsset>(
    `select e.id, e.name, upper(coalesce(e.meta->>'symbol', e.name)) as symbol,
            case when e.id = 'cg:solana' then $1 else e.meta#>>'{platforms,solana}' end as mint,
            coalesce(e.meta->>'image', ei.image_url) as image,
            count(distinct c.id)::int as "claimCount"
     from entities e
     left join entity_images ei on ei.entity_id = e.id
     left join edges ed on ed.dst_id = e.id and ed.dst_kind = 'entity' and ed.src_kind = 'claim'
      and ed.rel = 'about' and ed.retracted_at is null
     left join claims c on c.id::text = ed.src_id and c.status = 'live'
     where e.type = 'asset'
     group by e.id, ei.image_url
     order by "claimCount" desc, max(c.first_said_at) desc, e.name, e.id`,
    [SOL_MINT],
  );
  return rows.map(asset => ({
    ...asset, mint: asset.mint && isSolanaAddress(asset.mint) ? asset.mint : null,
  }));
}

export function recommendations(assets: MarketAsset[]) {
  return assets.filter(asset => asset.claimCount > 0).slice(0, 5);
}

/** The Solana mint an asset trades under, if any; SOL itself maps to its wrapped mint. */
export async function solanaMint(pool: pg.Pool, id: string): Promise<string | null> {
  if (id === "cg:solana") return SOL_MINT;
  const { rows } = await pool.query<{ mint: string | null }>(
    `select meta#>>'{platforms,solana}' as mint from entities where id = $1 and type = 'asset'`, [id]);
  const mint = rows[0]?.mint;
  return mint && isSolanaAddress(mint) ? mint : null;
}
