import type { Queryable } from "../db";
import type { Turn } from "../pipeline/turns";

/** Where the last turn written ends, in time and as a word position; {seq 0, t1 0, segmentId 0, word -1} when there is none. */
export async function cursor(db: Queryable, sessionId: string): Promise<{ seq: number; t1: number; segmentId: number; word: number }> {
  const { rows } = await db.query<{ seq: number; t1: number; last_segment_id: string; last_word: number }>(
    "select seq, t1, last_segment_id, last_word from outbox_turns where session_id = $1 order by seq desc limit 1",
    [sessionId],
  );
  const row = rows[0];
  // bigint comes back as a string from pg.
  return row ? { seq: row.seq, t1: row.t1, segmentId: Number(row.last_segment_id), word: row.last_word } : { seq: 0, t1: 0, segmentId: 0, word: -1 };
}

/** (session_id, seq) is the primary key: it is the backstop if two writers ever race on one session. */
/** Numbers the turns after the last seq, gapless, and returns how many were written. Single writer: one settler loop per session, serialised by createLoop. */
export async function append(db: Queryable, sessionId: string, turns: Turn[]): Promise<number> {
  if (turns.length === 0) return 0;
  const { seq } = await cursor(db, sessionId);
  await db.query(
    `insert into outbox_turns (session_id, seq, t0, t1, speaker_id, text, last_segment_id, last_word)
     select $1, $2::int + o.n, o.t0, o.t1, o.speaker_id, o.text, o.last_segment_id, o.last_word
     from unnest($3::float8[], $4::float8[], $5::text[], $6::text[], $7::bigint[], $8::int[])
       with ordinality as o(t0, t1, speaker_id, text, last_segment_id, last_word, n)
     order by o.n`,
    [
      sessionId, seq, turns.map((t) => t.t0), turns.map((t) => t.t1), turns.map((t) => t.speaker_id), turns.map((t) => t.text),
      turns.map((t) => t.end.segmentId), turns.map((t) => t.end.word),
    ],
  );
  return turns.length;
}

export async function unsent(db: Queryable, sessionId: string, limit: number): Promise<(Omit<Turn, "end"> & { seq: number })[]> {
  const { rows } = await db.query<Omit<Turn, "end"> & { seq: number }>(
    `select o.seq, o.t0, o.t1, o.speaker_id, o.text from outbox_turns o
     left join push_state p on p.session_id = o.session_id
     where o.session_id = $1 and o.seq > coalesce(p.sent_seq, 0)
     order by o.seq asc limit $2`,
    [sessionId, limit],
  );
  return rows;
}

/** Never moves backwards. */
export async function markSent(db: Queryable, sessionId: string, throughSeq: number): Promise<void> {
  await db.query(
    `insert into push_state (session_id, sent_seq) values ($1, $2)
     on conflict (session_id) do update set sent_seq = greatest(push_state.sent_seq, excluded.sent_seq)`,
    [sessionId, throughSeq],
  );
}

export async function setAside(db: Queryable, sessionId: string, reason: string): Promise<void> {
  await db.query(
    `insert into push_state (session_id, set_aside_at, set_aside_reason) values ($1, now(), $2)
     on conflict (session_id) do update set set_aside_at = now(), set_aside_reason = excluded.set_aside_reason`,
    [sessionId, reason],
  );
}

/** The settler's final run is done: no turn will be appended to this session again. */
export async function markSettled(db: Queryable, sessionId: string): Promise<void> {
  await db.query(
    `insert into push_state (session_id, settled_at) values ($1, now())
     on conflict (session_id) do update set settled_at = coalesce(push_state.settled_at, now())`,
    [sessionId],
  );
}

/** A later accepted batch ends a set-aside. */
export async function clearAside(db: Queryable, sessionId: string): Promise<void> {
  await db.query("update push_state set set_aside_at = null, set_aside_reason = null where session_id = $1", [sessionId]);
}

export async function markFinal(db: Queryable, sessionId: string): Promise<void> {
  await db.query(
    `insert into push_state (session_id, final_pushed_at) values ($1, now())
     on conflict (session_id) do update set final_pushed_at = now()`,
    [sessionId],
  );
}

/**
 * Every session that has a source, has not had its final push and is not set aside, with or without turns yet, so its
 * state is pushed from the start. A session set aside longer than retryAsideAfterS ago is listed again.
 */
export async function pending(
  db: Queryable,
  opts: { retryAsideAfterS?: number } = {},
): Promise<{ session_id: string; depth: number; settled: boolean; aside: boolean }[]> {
  const { rows } = await db.query<{ session_id: string; depth: string; settled: boolean; aside: boolean }>(
    `select s.id as session_id,
            (select count(*) from outbox_turns o where o.session_id = s.id and o.seq > coalesce(p.sent_seq, 0)) as depth,
            p.settled_at is not null as settled, p.set_aside_at is not null as aside
     from sessions s
     left join push_state p on p.session_id = s.id
     where s.source_id is not null and p.final_pushed_at is null
       and (p.set_aside_at is null or ($1::float8 is not null and p.set_aside_at < now() - make_interval(secs => $1::float8)))
     order by s.created_at asc`,
    [opts.retryAsideAfterS ?? null],
  );
  return rows.map((r) => ({ session_id: r.session_id, depth: Number(r.depth), settled: r.settled, aside: r.aside }));
}

/** Sessions with turns still to send, for the box status and the heartbeat. */
export async function depths(db: Queryable): Promise<{ session_id: string; depth: number }[]> {
  const { rows } = await db.query<{ session_id: string; depth: string }>(
    `select o.session_id, count(*) as depth from outbox_turns o
     left join push_state p on p.session_id = o.session_id
     where o.seq > coalesce(p.sent_seq, 0)
     group by o.session_id order by o.session_id`,
  );
  return rows.map((r) => ({ session_id: r.session_id, depth: Number(r.depth) }));
}

/** Sessions the pusher set aside because Fiber refused them, with why and since when. */
export async function listAside(db: Queryable): Promise<{ session_id: string; reason: string; at: string }[]> {
  const { rows } = await db.query<{ session_id: string; reason: string | null; at: Date }>(
    "select session_id, set_aside_reason as reason, set_aside_at as at from push_state where set_aside_at is not null order by set_aside_at asc",
  );
  return rows.map((r) => ({ session_id: r.session_id, reason: r.reason ?? "", at: r.at.toISOString() }));
}

/**
 * Sessions with a source that ended (stopped or degraded) more than endedBeforeS ago and were never settled or finally
 * pushed: their settler's final run did not happen. A degraded row from before stopped_at was set for it falls back to created_at.
 */
export async function unsettledEnded(db: Queryable, opts: { endedBeforeS: number; limit?: number }): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `select s.id from sessions s
     left join push_state p on p.session_id = s.id
     where s.source_id is not null and s.status in ('stopped', 'degraded')
       and p.final_pushed_at is null and p.settled_at is null
       and coalesce(s.stopped_at, s.created_at) < now() - make_interval(secs => $1::float8)
     order by coalesce(s.stopped_at, s.created_at) asc limit $2`,
    [opts.endedBeforeS, opts.limit ?? 200],
  );
  return rows.map((r) => r.id);
}
