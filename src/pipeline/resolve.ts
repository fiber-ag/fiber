import type { Db } from '../db/pool.ts';

export const RESOLVE_PROMPT = 'v1';
// From the dev data on 2026-12-05: true duplicates scored 0.30 and 0.60, the closest unrelated pair 0.25.
export const MIN_STATEMENT_SIM = 0.28;
// A replayed clip or syndicated passage: near-identical evidence text.
export const MIN_SPAN_SIM = 0.6;
export const WINDOW_DAYS = 7;
const MAX_ATTEMPTS = 3;

const ACTIVE = `retracted_at is null`;
const spansOf = (claim: string) =>
  `select s.id, s.text from edges e join spans s on s.id::text = e.dst_id
   where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = ${claim}.id::text and e.${ACTIVE}`;

/** Live claim pairs worth asking the resolve agent about, as [lo, hi] ids. */
export async function pendingPairs(db: Db, version: string, limit: number | null): Promise<[string, string][]> {
  // ponytail: self-join grows with claims per week; switch to the `%` operator on the gin index when it is slow.
  const { rows } = await db.query(
    `select b.id::text as lo, a.id::text as hi from claims a join claims b on b.id < a.id
     where a.status = 'live' and b.status = 'live'
       and a.call_id is distinct from b.call_id
       and abs(extract(epoch from a.first_said_at - b.first_said_at)) <= $3 * 86400
       and exists (select 1 from edges x join edges y on y.dst_kind = 'entity' and y.dst_id = x.dst_id
                   where x.rel = 'about' and x.src_kind = 'claim' and x.src_id = a.id::text and x.${ACTIVE}
                     and y.rel = 'about' and y.src_kind = 'claim' and y.src_id = b.id::text and y.${ACTIVE})
       and (similarity(a.statement, b.statement) >= $4
            or exists (select 1 from (${spansOf('a')}) sa, (${spansOf('b')}) sb where sa.id <> sb.id and similarity(sa.text, sb.text) >= $5))
       and not exists (select 1 from edges l where l.rel in ('supports', 'attacks') and l.src_kind = 'claim' and l.dst_kind = 'claim' and l.${ACTIVE}
                       and ((l.src_id = a.id::text and l.dst_id = b.id::text) or (l.src_id = b.id::text and l.dst_id = a.id::text)))
       and not exists (select 1 from llm_calls c where c.step = 'resolve' and c.subject_kind = 'pair' and c.subject_id = b.id || ':' || a.id
                       and c.prompt_version = $1 and c.error is null)
       and (select count(*) from llm_calls c where c.step = 'resolve' and c.subject_kind = 'pair' and c.subject_id = b.id || ':' || a.id
            and c.prompt_version = $1) < $6
     order by b.id, a.id
     limit $2`,
    [version, limit, WINDOW_DAYS, MIN_STATEMENT_SIM, MIN_SPAN_SIM, MAX_ATTEMPTS]);
  return rows.map((r) => [r.lo, r.hi]);
}
