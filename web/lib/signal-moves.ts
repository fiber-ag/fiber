import "server-only";
import { pool } from "./db.ts";

export type SignalMove = {
  target: string;
  label: string;
  window: "15m" | "1h" | "24h" | "7d";
  pctMove: number;
  benchmarkLabel: string;
  benchmarkPct: number;
  /** Macro tags this proxy move stands for; null when the claim names the target. */
  via: string | null;
};

export async function getSignalMoves(signalIds: readonly (number | string)[]): Promise<Map<string, SignalMove[]>> {
  const bySignal = new Map<string, SignalMove[]>();
  if (!signalIds.length) return bySignal;
  const { rows } = await pool.query<SignalMove & { signalId: string }>(
    `select m.signal_id::text as "signalId", m.target, m."window",
            coalesce(e.meta->>'symbol', e.name, initcap(replace(split_part(m.target, ':', 2), '-', ' '))) as label,
            m.pct_move as "pctMove", m.benchmark_pct as "benchmarkPct", m.via,
            coalesce(b.meta->>'symbol', b.name,
              case m.benchmark when 'bitcoin' then 'BTC' when 'solana' then 'SOL' when 'ethereum' then 'ETH' end,
              m.benchmark) as "benchmarkLabel"
     from signal_moves m
     left join entities e on split_part(m.target, ':', 1) = 'coin' and e.id = 'cg:' || split_part(m.target, ':', 2)
     left join entities b on b.id = 'cg:' || m.benchmark
     where m.signal_id = any($1::bigint[])
     order by m.signal_id, m.target, array_position(array['15m', '1h', '24h', '7d'], m."window")`,
    [signalIds],
  );
  for (const { signalId, ...move } of rows) {
    const existing = bySignal.get(signalId);
    if (existing) existing.push(move);
    else bySignal.set(signalId, [move]);
  }
  return bySignal;
}
