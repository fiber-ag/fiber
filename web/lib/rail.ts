import "server-only";
import { pool } from "./db.ts";
import type { EntityType } from "./types.ts";

type Entity = { id: string; name: string; type: EntityType; symbol: string | null; image: string | null };

/** A claim followed by an outsized 24h move in the token it names, measured against the benchmark. */
export type Mover = { claimId: string; statement: string; speaker: string | null; token: Entity | null; label: string; pct: number; benchmark: string; benchmarkPct: number };

/** How the week's claims lean on one tradable entity. */
export type Lean = { entity: Entity; bullish: number; bearish: number };

/** An entity whose share of today's claims is well above its share over the week before. */
export type Heat = { entity: Entity; today: number; before: number; ratio: number };

const ENTITY = `json_build_object('id', en.id, 'name', en.name, 'type', en.type, 'symbol', en.meta->>'symbol', 'image', ei.image_url)`;

export async function movers(n = 4): Promise<Mover[]> {
  // via is null keeps moves on a token the claim names, not a macro proxy. A move counts only when the token moved 2 points
  // more than its benchmark, so a day when BTC lifts everything does not fill the list. One claim per token.
  const { rows } = await pool.query(
    `select * from (
       select distinct on (m.target) c.id::text as "claimId", c.statement, m.pct_move as pct, m.benchmark, m.benchmark_pct as "benchmarkPct",
              initcap(replace(split_part(m.target, ':', 2), '-', ' ')) as label,
              (select en.name from edges v join entities en on en.id = v.src_id
                where v.rel = 'voices' and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null order by v.id limit 1) as speaker,
              (select ${ENTITY} from entities en left join entity_images ei on ei.entity_id = en.id
                where m.target like 'coin:%' and en.meta->>'coingecko_id' = substr(m.target, 6) order by en.id limit 1) as token
       from claim_moves m join claims c on c.id = m.claim_id
       where m."window" = '24h' and m.via is null and c.status = 'live' and c.first_said_at > now() - interval '3 days'
         and abs(m.pct_move) >= abs(m.benchmark_pct) + 2
       order by m.target, abs(m.pct_move) desc
     ) t order by abs(pct) desc limit $1`,
    [n],
  );
  return rows;
}

/** The entities this week's claims took a side on most, with how many leaned each way. */
export async function leans(n = 5, min = 5): Promise<Lean[]> {
  const { rows } = await pool.query<Lean>(
    `select ${ENTITY} as entity, l.bullish, l.bearish from (
       select stance_entity_id as id, count(*) filter (where stance = 'bullish')::int as bullish, count(*) filter (where stance = 'bearish')::int as bearish
       from claims where status = 'live' and first_said_at > now() - interval '7 days' and stance in ('bullish', 'bearish')
       group by 1 having count(*) >= $2
     ) l join entities en on en.id = l.id left join entity_images ei on ei.entity_id = en.id
     order by l.bullish + l.bearish desc limit $1`,
    [n, min],
  );
  return rows;
}

/**
 * Shares, not raw counts: claim volume swings with the pipeline (a backfill can quadruple a day), so an entity is
 * heating only when it takes a bigger slice of today's claims than of the week before.
 */
export async function heating(n = 5): Promise<Heat[]> {
  const { rows } = await pool.query<Heat>(
    `with c as (
       select e.dst_id as ent, cl.first_said_at > now() - interval '24 hours' as today
       from claims cl join edges e on e.src_kind = 'claim' and e.src_id = cl.id::text and e.rel = 'about' and e.dst_kind = 'entity' and e.retracted_at is null
       where cl.status = 'live' and cl.first_said_at > now() - interval '8 days'
     ), tot as (select greatest(count(*) filter (where today), 1) as t, greatest(count(*) filter (where not today), 1) as b from c),
     per as (select ent, count(*) filter (where today)::int as today, count(*) filter (where not today)::int as before from c group by ent)
     select ${ENTITY} as entity, per.today, per.before,
            ((per.today::float8 / tot.t) / ((per.before + 1)::float8 / tot.b)) as ratio
     from per cross join tot join entities en on en.id = per.ent left join entity_images ei on ei.entity_id = en.id
     where per.today >= 3
     order by ratio desc limit $1`,
    [n],
  );
  return rows.filter((r) => r.ratio >= 1.5);
}
