import "server-only";
import type { ClaimView } from "./claims.ts";
import type { ChartPin } from "./terminal.ts";
import { pool } from "./db.ts";
import { sourceName } from "./format.ts";

export type CompanyStats = {
  about: number; d7: number; facts: number; opinions: number; predictions: number;
  bull: number; bear: number; neutral: number;
  /** Claims the company voiced itself, and the distinct people who voiced a claim about it. */
  own: number; people: number;
};
export type DayCount = { day: string; n: number; bull: number; bear: number };
export type CompanyVoice = {
  id: string; name: string; type: string; image: string | null; headline: string | null;
  n: number; bull: number; bear: number; lastAt: string;
  claim: string; statement: string;
};
export type CompanyEvent = { id: string; name: string; occursOn: string | null; upcoming: boolean; claims: number };

/** Live claims about $1, one row each. */
const ABOUT = `about as (
  select distinct c.id, c.statement, c.kind, c.prediction is not null as predicts, c.first_said_at,
         case when c.stance_entity_id = $1 then c.stance end as stance
  from claims c join edges a on a.src_id = c.id::text and a.rel = 'about' and a.src_kind = 'claim'
    and a.dst_kind = 'entity' and a.retracted_at is null and a.dst_id = $1
  where c.status = 'live')`;
const VOICED = `v.rel = 'voices' and v.src_kind = 'entity' and v.dst_kind = 'claim' and v.retracted_at is null`;

export async function companyStats(id: string): Promise<CompanyStats> {
  const { rows } = await pool.query<CompanyStats>(`
    with ${ABOUT}
    select count(*)::int as about,
      count(*) filter (where first_said_at > now() - interval '7 days')::int as d7,
      count(*) filter (where coalesce(kind, case when predicts then 'prediction' end) = 'fact')::int as facts,
      count(*) filter (where kind = 'opinion')::int as opinions,
      count(*) filter (where coalesce(kind, case when predicts then 'prediction' end) = 'prediction')::int as predictions,
      count(*) filter (where stance = 'bullish')::int as bull,
      count(*) filter (where stance = 'bearish')::int as bear,
      count(*) filter (where stance = 'neutral')::int as neutral,
      (select count(*)::int from edges v join claims c on c.id::text = v.dst_id and c.status = 'live'
        where ${VOICED} and v.src_id = $1) as own,
      (select count(distinct v.src_id)::int from about c join edges v on v.dst_id = c.id::text and ${VOICED}
        join entities p on p.id = v.src_id and p.type = 'person') as people
    from about`, [id]);
  return rows[0];
}

/** Claims a day for the last `days` days, oldest first, with how many took each side on the company. */
export async function companyDays(id: string, days = 30): Promise<DayCount[]> {
  const { rows } = await pool.query<DayCount>(`
    with ${ABOUT}
    select d::date::text as day, count(c.id)::int as n,
      count(c.id) filter (where c.stance = 'bullish')::int as bull,
      count(c.id) filter (where c.stance = 'bearish')::int as bear
    from generate_series(current_date - ($2::int - 1), current_date, '1 day') d
    left join about c on (c.first_said_at at time zone 'UTC')::date = d::date
    group by d order by d`, [id, days]);
  return rows;
}

/** Who voiced claims about the company, people first, with the sides they took and their newest claim. */
export async function companyVoices(id: string, limit: number): Promise<CompanyVoice[]> {
  const { rows } = await pool.query<CompanyVoice>(`
    with ${ABOUT}
    select p.id, p.name, p.type, i.image_url as image, pr.headline, count(*)::int as n,
      count(*) filter (where c.stance = 'bullish')::int as bull,
      count(*) filter (where c.stance = 'bearish')::int as bear,
      max(c.first_said_at)::text as "lastAt",
      (array_agg(c.id::text order by c.first_said_at desc, c.id desc))[1] as claim,
      (array_agg(c.statement order by c.first_said_at desc, c.id desc))[1] as statement
    from about c join edges v on v.dst_id = c.id::text and ${VOICED}
    join entities p on p.id = v.src_id and p.id <> $1
    left join entity_images i on i.entity_id = p.id
    left join entity_profiles pr on pr.entity_id = p.id and pr.source <> 'none'
    group by p.id, p.name, p.type, i.image_url, pr.headline
    order by (p.type = 'person') desc, n desc, p.name limit $2`, [id, limit]);
  return rows;
}

/** Dated events the company's claims refer to: what is coming first, soonest first, then the most recent past. */
export async function companyEvents(id: string, limit: number): Promise<CompanyEvent[]> {
  const { rows } = await pool.query<CompanyEvent>(`
    with ${ABOUT}
    select ev.id::text, ev.name, ev.occurs_on::text as "occursOn", coalesce(ev.occurs_on >= current_date, false) as upcoming,
      count(*)::int as claims
    from about c join edges r on r.src_id = c.id::text and r.rel = 'refers_to' and r.src_kind = 'claim'
      and r.dst_kind = 'event' and r.retracted_at is null
    join events ev on ev.id::text = r.dst_id
    where ev.occurs_on is not null
    group by ev.id
    order by (ev.occurs_on >= current_date) desc,
      case when ev.occurs_on >= current_date then ev.occurs_on end, ev.occurs_on desc
    limit $2`, [id, limit]);
  return rows;
}

/** A claim as a pin on the price chart: just what the pin and its popover show. */
export function chartPin(c: ClaimView): ChartPin {
  const speaker = c.speakers[0];
  const evidence = c.evidence[0];
  const source = evidence ? sourceName(evidence.episode.source_id, evidence.episode.url) : "";
  return {
    id: Number(c.id),
    at: c.first_said_at,
    statement: c.statement,
    polarity: c.stance?.value ?? "none",
    quote: evidence?.quote ?? "",
    url: evidence?.episode.url ?? `/claims/${c.id}`,
    href: `/claims/${c.id}`,
    source: { name: source },
    speaker: { name: speaker?.name ?? (source || "Reported"), detail: speaker?.headline ?? "", image: speaker?.image ?? null },
  };
}
