import type { Queryable } from "../db";

/**
 * At startup every session row still 'starting' or 'live' has nothing serving it: the runner's links live in memory
 * and died with the previous process. They become degraded with a reason, which also gives them an end time; the
 * pusher's sweep then settles and finalises them and the scheduler starts fresh sessions for sources still live.
 */
export async function recoverOrphans(db: Queryable): Promise<number> {
  const { rowCount } = await db.query(
    `update sessions set status = 'degraded', error = 'worker restarted', stopped_at = coalesce(stopped_at, now())
     where status in ('starting', 'live')`,
  );
  return rowCount ?? 0;
}
