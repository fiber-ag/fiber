import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { transaction, type Db } from './db/pool.ts';

// The GPU box sits behind NAT, so it dials out: every few seconds it POSTs what it transcribed to /speech/sync and the
// answer tells it what was stored, which stream sources to transcribe and which sessions to stop.

const STATUSES = ['starting', 'live', 'stopped', 'error'] as const;
const REASONS = ['not_live', 'full', 'error'] as const;

export type SyncHost = { profile: string; device: string; asr: string; diarization: string | null;
  active_sessions: number; capacity: number | null; rtf: number | null };
export type SyncSegment = { seq: number; t0: number; t1: number; text: string; speaker: string | null };
export type SyncVoice = { speaker: string; n: number; embedding: number[] };
export type SyncSession = {
  id: string; source_id: string; video_id: string; status: (typeof STATUSES)[number]; error: string | null;
  started_at: string | null; model: string; diarization: boolean; segments: SyncSegment[]; voices: SyncVoice[];
};
export type Refused = { source_id: string; reason: (typeof REASONS)[number]; message: string };
export type SyncRequest = { host: SyncHost; sessions: SyncSession[]; refused: Refused[] };
export type SyncResponse = { acked: Record<string, number>; streams: { source_id: string; url: string }[]; stop: string[] };

class BadRequest extends Error {}

type Check<T> = (v: unknown, at: string) => T;
const fail = (at: string, want: string): never => { throw new BadRequest(`${at}: expected ${want}`); };
const str: Check<string> = (v, at) => (typeof v === 'string' ? v : fail(at, 'a string'));
const num: Check<number> = (v, at) => (typeof v === 'number' && Number.isFinite(v) ? v : fail(at, 'a number'));
const int: Check<number> = (v, at) => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : fail(at, 'a non-negative integer'));
const bool: Check<boolean> = (v, at) => (typeof v === 'boolean' ? v : fail(at, 'a boolean'));
const nullable = <T,>(c: Check<T>): Check<T | null> => (v, at) => (v === null ? null : c(v, at));
const oneOf = <T extends string>(values: readonly T[]): Check<T> => (v, at) =>
  (values.includes(v as T) ? v as T : fail(at, values.join(' | ')));
const iso: Check<string> = (v, at) => (!Number.isNaN(Date.parse(str(v, at))) ? v as string : fail(at, 'an ISO time'));
const list = <T,>(c: Check<T>, max = Infinity): Check<T[]> => (v, at) =>
  (Array.isArray(v) && v.length <= max ? v.map((x, i) => c(x, `${at}[${i}]`)) : fail(at, `an array of at most ${max}`));
const obj = (v: unknown, at: string): Record<string, unknown> =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : fail(at, 'an object'));

const segment: Check<SyncSegment> = (v, at) => {
  const o = obj(v, at);
  return { seq: int(o.seq, `${at}.seq`), t0: num(o.t0, `${at}.t0`), t1: num(o.t1, `${at}.t1`), text: str(o.text, `${at}.text`),
    speaker: nullable(str)(o.speaker, `${at}.speaker`) };
};
const voice: Check<SyncVoice> = (v, at) => {
  const o = obj(v, at);
  return { speaker: str(o.speaker, `${at}.speaker`), n: int(o.n, `${at}.n`), embedding: list(num)(o.embedding, `${at}.embedding`) };
};
const session: Check<SyncSession> = (v, at) => {
  const o = obj(v, at);
  const segments = list(segment, 500)(o.segments, `${at}.segments`);
  if (segments.some((g, i) => i > 0 && g.seq <= segments[i - 1].seq)) fail(`${at}.segments`, 'ascending seq');
  return { id: str(o.id, `${at}.id`), source_id: str(o.source_id, `${at}.source_id`), video_id: str(o.video_id, `${at}.video_id`),
    status: oneOf(STATUSES)(o.status, `${at}.status`), error: nullable(str)(o.error, `${at}.error`),
    started_at: nullable(iso)(o.started_at, `${at}.started_at`), model: str(o.model, `${at}.model`),
    diarization: bool(o.diarization, `${at}.diarization`), segments, voices: list(voice)(o.voices, `${at}.voices`) };
};
const refused: Check<Refused> = (v, at) => {
  const o = obj(v, at);
  return { source_id: str(o.source_id, `${at}.source_id`), reason: oneOf(REASONS)(o.reason, `${at}.reason`), message: str(o.message, `${at}.message`) };
};

export function parseSync(v: unknown): SyncRequest {
  const o = obj(v, 'body');
  const h = obj(o.host, 'host');
  return {
    host: { profile: str(h.profile, 'host.profile'), device: str(h.device, 'host.device'), asr: str(h.asr, 'host.asr'),
      diarization: nullable(str)(h.diarization, 'host.diarization'), active_sessions: int(h.active_sessions, 'host.active_sessions'),
      capacity: nullable(int)(h.capacity, 'host.capacity'), rtf: nullable(num)(h.rtf, 'host.rtf') },
    sessions: list(session)(o.sessions, 'sessions'),
    refused: list(refused)(o.refused, 'refused'),
  };
}

// Segments, voices and status land in one transaction, so a session reported stopped always has its last segment stored
// and windowing flushes its last window. A session already stopped is never moved back by a late retry of an old request.
async function storeSession(db: Db, s: SyncSession): Promise<number> {
  return transaction(db, async (client) => {
    const { id } = (await client.query(
      `insert into stream_sessions (source_id, video_id, status, started_at, error, asr_model, remote_id)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (remote_id) do update set
         status = case when stream_sessions.status in ('stopped', 'error') then stream_sessions.status else excluded.status end,
         started_at = coalesce(stream_sessions.started_at, excluded.started_at), error = excluded.error, asr_model = excluded.asr_model
       returning id`,
      [s.source_id, s.video_id, s.status, s.started_at, s.error, s.model, s.id],
    )).rows[0];
    const g = s.segments;
    if (g.length) {
      await client.query(
        `insert into stream_segments (session_id, seq, t0, t1, text, speaker)
         select $1, * from unnest($2::bigint[], $3::float8[], $4::float8[], $5::text[], $6::text[])
         on conflict (session_id, seq) do nothing`,
        [id, g.map((x) => x.seq), g.map((x) => x.t0), g.map((x) => x.t1), g.map((x) => x.text), g.map((x) => x.speaker)],
      );
    }
    for (const v of s.voices) {
      await client.query(
        `insert into session_voices (session_id, label, embedding, n) values ($1, $2, $3, $4)
         on conflict (session_id, label) do update set embedding = excluded.embedding, n = excluded.n, updated_at = now()
           where session_voices.n is distinct from excluded.n or session_voices.embedding is distinct from excluded.embedding`,
        [id, v.speaker, v.embedding, v.n]);
    }
    const { last_seq } = (await client.query(
      `update stream_sessions set last_seq = (select coalesce(max(seq), 0) from stream_segments where session_id = $1)
       where id = $1 returning last_seq::int`, [id])).rows[0];
    if (g.length) console.log(`${s.source_id}: ${g.length} segments, seq ${last_seq}, ${s.voices.length} voices, ${s.status}`);
    return last_seq;
  });
}

export async function applySync(db: Db, req: SyncRequest): Promise<SyncResponse> {
  await db.query(
    `insert into speech_host (id, health, seen_at) values (1, $1, now())
     on conflict (id) do update set health = excluded.health, seen_at = excluded.seen_at`,
    [{ ...req.host, refused: req.refused }],
  );
  const streams: { source_id: string; url: string }[] =
    (await db.query(`select id as source_id, url from sources where kind = 'stream' order by tier, id`)).rows;
  const known = new Set(streams.map((s) => s.source_id));
  const acked: Record<string, number> = {};
  for (const s of req.sessions) {
    if (!known.has(s.source_id)) {
      console.log(`speech: skipped session ${s.id}: ${s.source_id} is not a stream source`);
      continue;
    }
    acked[s.id] = await storeSession(db, s);
  }
  const stop = (await db.query(
    `select remote_id from stream_sessions where stop_requested and remote_id is not null and status in ('starting', 'live') order by created_at`,
  )).rows.map((r) => r.remote_id);
  return { acked, streams, stop };
}

const MAX_BODY = 8 * 1024 * 1024;
const digest = (s: string) => createHash('sha256').update(s).digest();

export function serveSpeech(db: Db, port = Number(process.env.SPEECH_PORT ?? 3200), token = process.env.SPEECH_TOKEN): Promise<Server> {
  if (!token) throw new Error('SPEECH_TOKEN is not set: the GPU box sends it as a bearer token');
  const expected = digest(`Bearer ${token}`);
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/speech/sync') return send(404, { error: 'not found' });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return send(401, { error: 'bad or missing bearer token' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) {
        res.setHeader('connection', 'close');
        return send(413, { error: `body over ${MAX_BODY} bytes` });
      }
      chunks.push(chunk);
    }
    let sync: SyncRequest;
    try {
      sync = parseSync(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch (err) {
      return send(400, { error: err instanceof BadRequest || err instanceof SyntaxError ? err.message : 'bad body' });
    }
    try {
      send(200, await applySync(db, sync));
    } catch (err) {
      console.error('speech: sync failed', err);
      send(500, { error: 'sync failed' });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      console.log(`speech: listening on 127.0.0.1:${(server.address() as { port: number }).port}/speech/sync`);
      resolve(server);
    });
  });
}

export async function stopStream(db: Db, id: string) {
  const r = await db.query(
    `update stream_sessions set stop_requested = true where id::text = $1 and remote_id is not null returning status`, [id]);
  if (!r.rowCount) throw new Error(`no remote stream session ${id}: see \`pnpm fiber stream status\``);
  console.log(`session ${id}: stop requested; the GPU box stops it on its next sync and sends its last segments`);
}

type Health = SyncHost & { refused: Refused[] };

export async function streamStatus(db: Db) {
  const host: { health: Health; age: number } | undefined = (await db.query(
    `select health, extract(epoch from now() - seen_at)::int as age from speech_host where id = 1`)).rows[0];
  if (!host) console.log('speech: never heard from the GPU box');
  else {
    const h = host.health;
    console.log(`speech: last heard ${host.age} s ago; profile ${h.profile}, ${h.asr} on ${h.device}, diarization ${h.diarization ? 'on' : 'off'}; ` +
      `${h.active_sessions} live of ${h.capacity ?? '?'} it can carry (rtf ${h.rtf ?? 'not measured yet'})`);
    for (const r of h.refused) console.log(`  ${r.source_id}: ${r.reason}: ${r.message}`);
  }
  const rows = (await db.query(
    `select s.id, s.source_id, s.video_id, s.status, s.started_at, s.last_seq, s.asr_model, s.remote_id, s.stop_requested,
            count(g.id)::int as segments, count(g.id) filter (where not g.windowed)::int as pending
     from stream_sessions s left join stream_segments g on g.session_id = s.id
     group by s.id order by s.created_at`,
  )).rows;
  for (const r of rows) {
    const started = r.started_at ? r.started_at.toISOString().slice(0, 16).replace('T', ' ') : '-';
    console.log(`${r.id} ${r.source_id} ${r.video_id} ${r.status.padEnd(8)} started ${started}  seq ${r.last_seq}  ` +
      `${r.segments} segments (${r.pending} pending)  ${r.asr_model ?? '-'}${r.remote_id ? '' : '  local'}` +
      `${r.stop_requested && ['starting', 'live'].includes(r.status) ? '  stopping' : ''}`);
  }
}
