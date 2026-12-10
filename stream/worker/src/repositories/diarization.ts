import { WindowRecord, type Match, type Turn } from "../contracts";
import type { Queryable } from "../db";
import { effectiveTurns, type TimelineWindow } from "../pipeline/timeline";

interface Row {
  id: string;
  t0: number;
  t1: number;
  gpu_ms: number;
  matches: Match[];
}

const COLUMNS = "id, t0, t1, gpu_ms, matches";
// bigserial comes back as a string from pg.
const toWindow = (row: Row): WindowRecord => WindowRecord.parse({ ...row, id: Number(row.id) });

export async function insertWindow(
  db: Queryable,
  sessionId: string,
  input: { t0: number; t1: number; gpuMs: number; matches: Match[]; turns: Turn[] },
): Promise<WindowRecord> {
  const { rows } = await db.query<Row>(
    `insert into diar_windows (session_id, t0, t1, gpu_ms, matches) values ($1, $2, $3, $4, $5) returning ${COLUMNS}`,
    [sessionId, input.t0, input.t1, input.gpuMs, JSON.stringify(input.matches)],
  );
  const window = toWindow(rows[0]!);
  if (input.turns.length > 0) {
    await db.query(
      `insert into turns (session_id, window_id, t0, t1, speaker_id)
       select $1, $2, * from unnest($3::float8[], $4::float8[], $5::text[])`,
      [sessionId, window.id, input.turns.map((t) => t.t0), input.turns.map((t) => t.t1), input.turns.map((t) => t.speaker_id)],
    );
  }
  return window;
}

export async function windowsFor(db: Queryable, sessionId: string, speakerId: string, limit = 30): Promise<WindowRecord[]> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from diar_windows
     where session_id = $1 and matches @> $2::jsonb
     order by t1 desc, id desc limit $3`,
    [sessionId, JSON.stringify([{ speaker_id: speakerId }]), limit],
  );
  return rows.map(toWindow);
}

/**
 * The turns in force over [t0, t1], as the timeline rules them: the windows overlapping the range, each speaking only
 * until the next one starts, clipped to the range. Labels are as stored; merges are not resolved here.
 */
export async function turnsInForce(db: Queryable, sessionId: string, t0: number, t1: number): Promise<Turn[]> {
  const { rows } = await db.query<{ id: string; w_t0: number; w_t1: number; t0: number | null; t1: number | null; speaker_id: string | null }>(
    `select w.id, w.t0 as w_t0, w.t1 as w_t1, t.t0, t.t1, t.speaker_id
     from diar_windows w left join turns t on t.window_id = w.id
     where w.session_id = $1 and w.t0 < $3 and w.t1 > $2
     order by w.t0 asc, w.id asc, t.t0 asc`,
    [sessionId, t0, t1],
  );
  const windows: TimelineWindow[] = [];
  let lastId: string | null = null;
  for (const row of rows) {
    if (row.id !== lastId) {
      windows.push({ t0: row.w_t0, t1: row.w_t1, turns: [] });
      lastId = row.id;
    }
    if (row.speaker_id !== null) windows.at(-1)!.turns.push({ t0: row.t0!, t1: row.t1!, speaker_id: row.speaker_id });
  }
  return effectiveTurns(windows).flatMap((t) => {
    const from = Math.max(t.t0, t0);
    const to = Math.min(t.t1, t1);
    return to > from ? [{ ...t, t0: from, t1: to }] : [];
  });
}

/** The window with the latest t0, the one that says how far diarization has settled. Null before the first. */
export async function latestWindow(db: Queryable, sessionId: string): Promise<{ t0: number; t1: number } | null> {
  const { rows } = await db.query<{ t0: number; t1: number }>(
    `select t0, t1 from diar_windows where session_id = $1 order by t0 desc, id desc limit 1`,
    [sessionId],
  );
  return rows[0] ? { t0: rows[0].t0, t1: rows[0].t1 } : null;
}
