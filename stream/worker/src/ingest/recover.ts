import type { Queryable } from "../db";

/**
 * At startup every session row still 'starting' or 'live' has nothing serving it: the runner's links live in memory
 * and died with the previous process. They become degraded with a reason, which also gives them an end time; the
 * pusher's sweep then settles and finalises them and the scheduler starts fresh sessions for sources still live.
 * A video run cut off this way is a failed try of its video, unless its speaker pass had already landed.
 */
export async function recoverOrphans(db: Queryable): Promise<number> {
  const { rowCount } = await db.query(
    `update sessions set status = 'degraded', error = 'worker restarted', stopped_at = coalesce(stopped_at, now()),
       error_kind = case when kind = 'video' and not complete then 'failed' else error_kind end
     where status in ('starting', 'live')`,
  );
  return rowCount ?? 0;
}
