import type { Queryable } from "../db";
import { AIRED_AFTER } from "../pipeline/promos";

// Two hearings of a run closer than this are one airing: a host repeating a phrase is not a promo.
const AIRING_GAP = "10 minutes";
const KEEP = "14 days";

/** The runs among these that earlier airings on this source already held. */
export async function airedBefore(db: Queryable, source: string, hashes: string[]): Promise<Set<string>> {
  const { rows } = await db.query<{ hash: string }>(
    `select hash from heard_runs where source = $1 and hash = any($2::bigint[]) and airings >= $3`,
    [source, hashes, AIRED_AFTER],
  );
  return new Set(rows.map((r) => r.hash));
}

/** Counts one hearing of each run; a run heard again within the gap is still the same airing. */
export async function record(db: Queryable, source: string, hashes: string[], at: Date): Promise<void> {
  await db.query(
    `insert into heard_runs (source, hash, last_heard) select $1, h, $3 from unnest($2::bigint[]) h
     on conflict (source, hash) do update set airings = heard_runs.airings + 1, last_heard = excluded.last_heard
       where excluded.last_heard - heard_runs.last_heard >= $4::interval`,
    [source, hashes, at, AIRING_GAP],
  );
}

/** Drops the runs no airing has held for two weeks. */
export async function prune(db: Queryable, at: Date): Promise<void> {
  await db.query(`delete from heard_runs where last_heard < $1::timestamptz - $2::interval`, [at, KEEP]);
}
