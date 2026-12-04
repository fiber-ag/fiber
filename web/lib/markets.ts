import "server-only";
import { pool } from "./db.ts";
import type { MarketDirection, SignalMarketTag } from "@/components/MarketTags";

export async function getSignalMarkets(signalIds: number[]): Promise<Record<number, SignalMarketTag[]>> {
  if (signalIds.length === 0) return {};
  const { rows } = await pool.query<{ signal_id: string; target: string; direction: MarketDirection }>(
    `select signal_id::text, target, direction
     from signal_markets
     where signal_id = any($1::bigint[])
     order by signal_id, target`,
    [signalIds],
  );
  const bySignal: Record<number, SignalMarketTag[]> = {};
  for (const r of rows) {
    const id = Number(r.signal_id);
    (bySignal[id] ??= []).push({ target: r.target, direction: r.direction });
  }
  return bySignal;
}
