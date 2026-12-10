import "server-only";
import { pool } from "./db.ts";
import { sourceName } from "./format.ts";

/** Sources the GPU box can transcribe: live streams, and YouTube channels (their uploads). `fiber speech list` reads the same,
 *  and `pending` counts the uploads /speech/sync offers the box (src/speech.ts). */
const ELIGIBLE = String.raw`(kind = 'stream' or (kind = 'rss' and url ~ '^https://www\.youtube\.com/feeds/videos\.xml\?channel_id='))`;

export type SpeechSource = { id: string; name: string; kind: "stream" | "youtube"; on: boolean; running: number; pending: number };

export async function speechSources(): Promise<SpeechSource[]> {
  const { rows } = await pool.query<{ id: string; kind: string; speech: boolean; running: number; pending: number }>(
    `select s.id, s.kind, s.speech,
       (select count(*)::int from stream_sessions ss where ss.source_id = s.id and ss.status in ('starting', 'live')) as running,
       (select count(*)::int from videos v where v.source_id = s.id and (v.status = 'pending' or (v.status = 'error' and v.attempts < 3))
          and v.published_at >= '2026-01-01') as pending
     from sources s where ${ELIGIBLE} order by s.kind desc, s.tier, s.id`,
  );
  return rows.map((r) => ({ id: r.id, name: sourceName(r.id), kind: r.kind === "stream" ? "stream" : "youtube", on: r.speech, running: r.running, pending: r.pending }));
}

export async function setSourceSpeech(id: string, on: boolean): Promise<boolean> {
  const r = await pool.query(`update sources set speech = $2 where id = $1 and ${ELIGIBLE}`, [id, on]);
  return (r.rowCount ?? 0) > 0;
}
