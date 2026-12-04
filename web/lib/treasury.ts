import "server-only";
import { pool } from "./db.ts";

// Reads the cached tables filled by `fiber treasury backfill`; never calls CoinGecko.

export type TreasurySplitRow = {
  start_date: string;
  end_date: string;
  start_units: number;
  end_units: number;
  start_price: number | null;
  end_price: number | null;
  start_price_day: string | null;
  end_price_day: string | null;
  units_effect_usd: number | null;
  price_effect_usd: number | null;
  total_usd: number | null;
  end_source_url: string;
  pool: string;
};

export async function getTreasurySplits(entityId: string, coinId = "solana"): Promise<TreasurySplitRow[]> {
  const { rows } = await pool.query(
    `select s.start_date::text, s.end_date::text, s.start_units, s.end_units, s.start_price, s.end_price,
            s.start_price_day::text, s.end_price_day::text, s.units_effect_usd, s.price_effect_usd, s.total_usd,
            s.end_source_url, s.pool
     from treasury_splits s
     where s.coin_id = $2 and s.treasury_id in (select treasury_id from treasury_balances where entity_id = $1)
     order by s.start_date`,
    [entityId, coinId],
  );
  return rows;
}

export function formatUsd(n: number): string {
  const sign = n < 0 ? "−" : "+";
  const a = Math.abs(n);
  const body = a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(0)}K` : a.toFixed(0);
  return `${sign}$${body}`;
}

export const formatUnits = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
