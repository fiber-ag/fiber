import { transaction, type Db } from './db/pool.ts';

export type RemoteSession = {
  id: string;
  url: string;
  video_id: string;
  status: 'starting' | 'live' | 'stopped' | 'error';
  error: string | null;
  started_at: string | null;
  last_seq: number;
  model: string;
  diarization: boolean;
};
export type RemoteSegment = { seq: number; t0: number; t1: number; text: string; speaker: string | null };
export type RemoteVoice = { speaker: string; n: number; embedding: number[] };
export type Speech = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => Promise<T>;

export class SpeechError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function speechClient(env: NodeJS.ProcessEnv = process.env): Speech {
  const token = env.SPEECH_TOKEN;
  if (!token) throw new Error('SPEECH_TOKEN is not set: add the token the speech service was started with to .env');
  const base = env.SPEECH_URL ?? 'http://127.0.0.1:8100';
  return async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const cause = (err as Error & { cause?: Error }).cause?.message ?? (err as Error).message;
      throw new Error(`speech service unreachable at ${base}: ${cause}`);
    }
    if (!res.ok) throw new SpeechError(res.status, `speech ${method} ${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  };
}

type Local = { id: string; source_id: string; remote_id: string; last_seq: string };

// Status is read before the segments, so a session that stopped has all its segments pulled by the time it is
// marked stopped here and windowing flushes its last window.
async function pullSession(db: Db, speech: Speech, s: Local): Promise<string> {
  const remote = await speech<RemoteSession>('GET', `/sessions/${s.remote_id}`);
  let after = Number(s.last_seq);
  let pulled = 0;
  for (;;) {
    const page = await speech<RemoteSegment[]>('GET', `/sessions/${s.remote_id}/segments?after=${after}&limit=500`);
    if (page.length === 0) break;
    await transaction(db, async (client) => {
      await client.query(
        `insert into stream_segments (session_id, seq, t0, t1, text, speaker)
         select $1, * from unnest($2::bigint[], $3::float8[], $4::float8[], $5::text[], $6::text[])
         on conflict (session_id, seq) do nothing`,
        [s.id, page.map((g) => g.seq), page.map((g) => g.t0), page.map((g) => g.t1), page.map((g) => g.text), page.map((g) => g.speaker)],
      );
      await client.query('update stream_sessions set last_seq = greatest(last_seq, $2) where id = $1', [s.id, page.at(-1)!.seq]);
    });
    after = page.at(-1)!.seq;
    pulled += page.length;
  }
  const voices = await pullVoices(db, speech, s);
  await db.query(
    'update stream_sessions set status = $2, started_at = coalesce($3, started_at), error = $4, asr_model = $5 where id = $1',
    [s.id, remote.status, remote.started_at, remote.error, remote.model],
  );
  return `${s.source_id}: pulled ${pulled} segments, seq ${after}, ${voices} voices, ${remote.status}`;
}

// Each voice's centroid embedding, for voiceprint matching. A speech service from before voices existed answers 404.
async function pullVoices(db: Db, speech: Speech, s: Local): Promise<number> {
  let voices: RemoteVoice[];
  try {
    voices = await speech<RemoteVoice[]>('GET', `/sessions/${s.remote_id}/voices`);
  } catch (err) {
    if (err instanceof SpeechError && err.status === 404) return 0;
    throw err;
  }
  for (const v of voices) {
    await db.query(
      `insert into session_voices (session_id, label, embedding, n) values ($1, $2, $3, $4)
       on conflict (session_id, label) do update set embedding = excluded.embedding, n = excluded.n, updated_at = now()
         where session_voices.n is distinct from excluded.n or session_voices.embedding is distinct from excluded.embedding`,
      [s.id, v.speaker, v.embedding, v.n]);
  }
  return voices.length;
}

export async function pullStreams(db: Db, speech: () => Speech = speechClient) {
  const sessions: Local[] = (await db.query(
    `select id, source_id, remote_id, last_seq from stream_sessions
     where remote_id is not null and status in ('starting', 'live') order by created_at`,
  )).rows;
  if (sessions.length === 0) return;
  const client = speech();
  for (const s of sessions) {
    try {
      console.log(await pullSession(db, client, s));
    } catch (err) {
      console.log(`${s.source_id}: speech pull failed: ${(err as Error).message}`);
    }
  }
}

// The speech service returns the running session for a broadcast it already transcribes, so this only records a new one.
async function ensureSession(db: Db, speech: Speech, sourceId: string, url: string): Promise<string | null> {
  const { id: remoteId } = await speech<{ id: string }>('POST', '/sessions', { url, start: 'live_edge' });
  if ((await db.query('select 1 from stream_sessions where remote_id = $1', [remoteId])).rowCount) return null;
  const r = await speech<RemoteSession>('GET', `/sessions/${remoteId}`);
  const { id } = (await db.query(
    `insert into stream_sessions (source_id, video_id, status, started_at, error, asr_model, remote_id)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (remote_id) do update set status = excluded.status
     returning id`,
    [sourceId, r.video_id, r.status, r.started_at, r.error, r.model, remoteId],
  )).rows[0];
  return `session ${id}: ${sourceId} ${r.video_id} ${r.status}, ${r.model}, diarization ${r.diarization ? 'on' : 'off'} (remote ${remoteId})`;
}

// Each stream source is a watch URL or a channel's /live page; whichever is live now gets a session. A source that is
// not live is skipped quietly, so a channel starts transcribing on the first poll after it goes live. Sources are tried
// in tier order, so when the GPU is full (503) the higher tiers already hold its sessions. A full GPU and any other
// refusal, such as a region block, are logged on every poll.
export async function watchStreams(db: Db, speech: () => Speech = speechClient) {
  const sources: { id: string; url: string }[] = (await db.query(`select id, url from sources where kind = 'stream' order by tier, id`)).rows;
  if (sources.length === 0) return;
  const client = speech();
  for (const s of sources) {
    try {
      const started = await ensureSession(db, client, s.id, s.url);
      if (started) console.log(started);
    } catch (err) {
      if (err instanceof SpeechError && err.status === 400 && err.message.includes(' is not live')) continue;
      console.log(err instanceof SpeechError && err.status === 503
        ? `${s.id}: live, but the speech GPU is full: ${err.message}`
        : `${s.id}: speech start failed: ${(err as Error).message}`);
    }
  }
}

export async function startStream(db: Db, url: string, speech: Speech = speechClient()) {
  const source = (await db.query(`select id from sources where kind = 'stream' and url = $1`, [url])).rows[0];
  if (!source) throw new Error(`no stream source has url ${url}: add it to registry/sources.json and run \`pnpm fiber seed\``);
  console.log((await ensureSession(db, speech, source.id, url)) ?? `${source.id} is already being transcribed: see \`pnpm fiber stream status\``);
}

export async function stopStream(db: Db, id: string, speech: Speech = speechClient()) {
  const s = (await db.query('select remote_id from stream_sessions where id::text = $1', [id])).rows[0];
  if (!s?.remote_id) throw new Error(`no remote stream session ${id}: see \`pnpm fiber stream status\``);
  const r = await speech<RemoteSession>('POST', `/sessions/${s.remote_id}/stop`);
  console.log(`session ${id}: ${r.status}; the next poll pulls its last segments and marks it stopped`);
}

type Health = { profile: string; device: string; models: { asr: string; diarization: string | null }; active_sessions: number;
  rtf: number | null; capacity: number | null };

export async function streamStatus(db: Db, speech: () => Speech = speechClient) {
  try {
    const h = await speech()<Health>('GET', '/health');
    console.log(`speech: profile ${h.profile}, ${h.models.asr} on ${h.device}, diarization ${h.models.diarization ? 'on' : 'off'}; ` +
      `${h.active_sessions} live of ${h.capacity ?? '?'} it can carry (rtf ${h.rtf ?? 'not measured yet'})`);
  } catch (err) {
    console.log(`speech: ${(err as Error).message}`);
  }
  const rows = (await db.query(
    `select s.id, s.source_id, s.video_id, s.status, s.started_at, s.last_seq, s.asr_model, s.remote_id,
            count(g.id)::int as segments, count(g.id) filter (where not g.windowed)::int as pending
     from stream_sessions s left join stream_segments g on g.session_id = s.id
     group by s.id order by s.created_at`,
  )).rows;
  for (const r of rows) {
    const started = r.started_at ? r.started_at.toISOString().slice(0, 16).replace('T', ' ') : '-';
    console.log(`${r.id} ${r.source_id} ${r.video_id} ${r.status.padEnd(8)} started ${started}  seq ${r.last_seq}  ` +
      `${r.segments} segments (${r.pending} pending)  ${r.asr_model ?? '-'}${r.remote_id ? '' : '  local'}`);
  }
}
