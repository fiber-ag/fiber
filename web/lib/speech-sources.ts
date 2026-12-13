import "server-only";
import { pool } from "./db.ts";
import { sourceName } from "./format.ts";

/** Sources the GPU box can be switched on for: live streams. `fiber speech list` reads the same. A recorded video is
 *  added as a link, never by switching a channel on. */
const ELIGIBLE = `(kind = 'stream')`;

export type SpeechSource = { id: string; name: string; on: boolean; running: number };

export async function speechSources(): Promise<SpeechSource[]> {
  const { rows } = await pool.query<{ id: string; speech: boolean; running: number }>(
    `select s.id, s.speech,
       (select count(*)::int from stream_sessions ss where ss.source_id = s.id and ss.kind = 'live' and ss.status in ('starting', 'live')) as running
     from sources s where ${ELIGIBLE} order by s.tier, s.id`,
  );
  return rows.map((r) => ({ id: r.id, name: sourceName(r.id), on: r.speech, running: r.running }));
}

export async function setSourceSpeech(id: string, on: boolean): Promise<boolean> {
  const r = await pool.query(`update sources set speech = $2 where id = $1 and ${ELIGIBLE}`, [id, on]);
  return (r.rowCount ?? 0) > 0;
}
