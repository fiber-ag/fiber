import type { Db } from './db/pool.ts';

export type CostRow = {
  step: string; model: string; calls: number; errors: number; cost: number;
  fresh: number; cache_write: number; cache_read: number; output: number;
};
export type CostReport = {
  from: Date; to: Date; rows: CostRow[]; shadow: CostRow[]; items: number; claims: number;
  total: number; per_item: number | null; per_claim: number | null; calls_per_claim: number | null;
};

// Shadow calls (context.shadow_of, see runAgent) are a model trial running beside the real call: reported apart so
// a trial never reads as the pipeline costing more.
export async function costReport(db: Db, { from, to }: { from: Date; to: Date }): Promise<CostReport> {
  const { rows } = await db.query(
    `select coalesce(context ? 'shadow_of', false) as shadow, step, model, count(*)::int as calls, count(error)::int as errors,
            coalesce(sum((usage->>'cost_usd')::float8), 0) as cost,
            coalesce(sum((usage->>'input_tokens')::int), 0)::int as fresh,
            coalesce(sum((usage->>'cache_creation_input_tokens')::int), 0)::int as cache_write,
            coalesce(sum((usage->>'cache_read_input_tokens')::int), 0)::int as cache_read,
            coalesce(sum((usage->>'output_tokens')::int), 0)::int as output
     from llm_calls where created_at >= $1 and created_at < $2 group by 1, 2, 3 order by 2, 3`,
    [from, to],
  );
  const [n] = (await db.query(
    `select (select count(*) from items where ingested_at >= $1 and ingested_at < $2)::int as items,
            (select count(*) from claims where created_at >= $1 and created_at < $2)::int as claims`,
    [from, to],
  )).rows;
  const strip = ({ shadow: _, ...r }: CostRow & { shadow: boolean }): CostRow => r;
  const main = rows.filter((r) => !r.shadow).map(strip);
  const total = main.reduce((a, r) => a + r.cost, 0);
  const calls = main.reduce((a, r) => a + r.calls, 0);
  const per = (x: number, d: number) => (d ? x / d : null);
  return {
    from, to, rows: main, shadow: rows.filter((r) => r.shadow).map(strip), items: n.items, claims: n.claims,
    total, per_item: per(total, n.items), per_claim: per(total, n.claims), calls_per_claim: per(calls, n.claims),
  };
}
