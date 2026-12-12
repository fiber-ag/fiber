import { z } from "zod";

import { Session, type ErrorKind, type Media, type SessionKind, type SessionStatus } from "../contracts";
import type { Queryable } from "../db";
import { TerminalError } from "../lib/errors";
import { videoIdFromUrl } from "../lib/youtube-id";

interface Row {
  id: string;
  source_url: string | null;
  source_file: string | null;
  source_id: string | null;
  priority: number | null;
  replay_of: string | null;
  status: string;
  started_at: Date | null;
  stopped_at: Date | null;
  config: Record<string, unknown>;
  models: Record<string, string>;
  error: string | null;
  created_at: Date;
  kind: string;
  media: unknown;
  complete: boolean;
  error_kind: string | null;
}

const COLUMNS = "id, source_url, source_file, source_id, priority, replay_of, status, started_at, stopped_at, config, models, error, created_at, kind, media, complete, error_kind";

function toFoundSession(id: string, row: Row | undefined): Session {
  if (!row) throw new TerminalError(`session ${id} not found`);
  return toSession(row);
}

function toSession(row: Row): Session {
  return Session.parse({
    ...row,
    video_id: row.source_url ? videoIdFromUrl(row.source_url) : null,
    started_at: row.started_at?.toISOString() ?? null,
    stopped_at: row.stopped_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
  });
}

export interface NewSession {
  sourceUrl: string | null;
  sourceFile: string | null;
  config: Record<string, unknown>;
  replayOf?: string | null;
  sourceId?: string | null;
  priority?: number | null;
  kind?: SessionKind;
}

export async function create(db: Queryable, input: NewSession): Promise<Session> {
  const { rows } = await db.query<Row>(
    `insert into sessions (source_url, source_file, config, replay_of, source_id, priority, kind) values ($1, $2, $3, $4, $5, $6, $7) returning ${COLUMNS}`,
    [input.sourceUrl, input.sourceFile, JSON.stringify(input.config), input.replayOf ?? null, input.sourceId ?? null, input.priority ?? null, input.kind ?? "live"],
  );
  return toSession(rows[0]!);
}

/** What a session's promos are remembered under: its source, so every session of one channel shares them. */
export const sourceKey = (s: Pick<Session, "source_id" | "source_url" | "source_file">): string => s.source_id ?? s.source_url ?? s.source_file ?? "unknown";

export async function get(db: Queryable, id: string): Promise<Session | null> {
  // Postgres raises on a malformed uuid literal; a bad id is a 404, not a 500.
  if (!z.uuid().safeParse(id).success) return null;
  const { rows } = await db.query<Row>(`select ${COLUMNS} from sessions where id = $1`, [id]);
  return rows[0] ? toSession(rows[0]) : null;
}

export async function list(db: Queryable): Promise<Session[]> {
  const { rows } = await db.query<Row>(`select ${COLUMNS} from sessions order by created_at desc limit 100`);
  return rows.map(toSession);
}

export async function markStarted(db: Queryable, id: string, input: { startedAt: string; models: Record<string, string> }): Promise<Session> {
  const { rows } = await db.query<Row>(
    `update sessions set status = 'live', started_at = $2, models = $3 where id = $1 returning ${COLUMNS}`,
    [id, input.startedAt, JSON.stringify(input.models)],
  );
  return toFoundSession(id, rows[0]);
}

export async function setStatus(db: Queryable, id: string, status: SessionStatus): Promise<Session> {
  const { rows } = await db.query<Row>(
    // stopped_at is audited: a repeated stop must not move the original stop time. A degraded session has ended too.
    `update sessions set status = $2::text, stopped_at = case when $2::text in ('stopped', 'degraded') then coalesce(stopped_at, now()) else stopped_at end
     where id = $1 returning ${COLUMNS}`,
    [id, status],
  );
  return toFoundSession(id, rows[0]);
}

/** Ends the session as degraded with a reason: its speech link is gone or silent and nothing serves it. */
export async function setDegraded(db: Queryable, id: string, error: string): Promise<Session> {
  const { rows } = await db.query<Row>(
    // A stop that landed first wins: a stopped session is left as it is.
    `update sessions set status = 'degraded', stopped_at = coalesce(stopped_at, now()), error = $2, error_kind = coalesce(error_kind, 'failed')
     where id = $1 and status <> 'stopped' returning ${COLUMNS}`,
    [id, error],
  );
  if (rows[0]) return toSession(rows[0]);
  const current = await get(db, id);
  if (!current) throw new TerminalError(`session ${id} not found`);
  return current;
}

/** Stops the session and keeps why, so an error end is never a black box. `kind` says what sort of end it was. */
export async function setError(db: Queryable, id: string, error: string, kind: ErrorKind = "failed"): Promise<Session> {
  const { rows } = await db.query<Row>(
    `update sessions set status = 'stopped', stopped_at = coalesce(stopped_at, now()), error = $2, error_kind = $3 where id = $1 returning ${COLUMNS}`,
    [id, error, kind],
  );
  return toFoundSession(id, rows[0]);
}

/** What the speech service learned about the video when it looked it up. */
export async function setMedia(db: Queryable, id: string, media: Media): Promise<Session> {
  const { rows } = await db.query<Row>(`update sessions set media = $2 where id = $1 returning ${COLUMNS}`, [id, JSON.stringify(media)]);
  return toFoundSession(id, rows[0]);
}

/** A video run's whole-file speaker pass has landed: from here it is a transcript. */
export async function markComplete(db: Queryable, id: string): Promise<Session> {
  const { rows } = await db.query<Row>(`update sessions set complete = true where id = $1 returning ${COLUMNS}`, [id]);
  return toFoundSession(id, rows[0]);
}

/**
 * The URLs of video runs that ended and whose outcome Fiber does not have yet, or got less than graceS ago. Until then
 * Fiber's plan still lists the video as it was before the run, and starting it again would run it twice.
 */
export async function unsettledVideoUrls(db: Queryable, graceS: number): Promise<Set<string>> {
  const { rows } = await db.query<{ source_url: string }>(
    `select distinct s.source_url from sessions s
     left join push_state p on p.session_id = s.id
     where s.kind = 'video' and s.source_id is not null and s.source_url is not null and s.status in ('stopped', 'degraded')
       and (p.final_pushed_at is null or p.final_pushed_at > now() - make_interval(secs => $1::float8))`,
    [graceS],
  );
  return new Set(rows.map((r) => r.source_url));
}
