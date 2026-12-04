import "server-only";
import { pool } from "./db.ts";
import type { MarketDirection, MarketTally, SignalMarketTag } from "@/components/MarketTags";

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

export async function getMarketTallies(hours = 24, limit = 16): Promise<MarketTally[]> {
  const { rows } = await pool.query<{
    target: string;
    up: number;
    down: number;
    neutral: number;
    total: number;
  }>(
    `select sm.target,
            count(*) filter (where sm.direction = 'up')::int as up,
            count(*) filter (where sm.direction = 'down')::int as down,
            count(*) filter (where sm.direction = 'neutral')::int as neutral,
            count(*)::int as total
     from signal_markets sm
     join signals s on s.id = sm.signal_id
     join items i on i.id = s.item_id
     where s.status = 'ok'
       and coalesce(i.published_at, s.created_at) > now() - make_interval(hours => $1)
     group by sm.target
     order by total desc, sm.target
     limit $2`,
    [hours, limit],
  );
  return rows;
}
