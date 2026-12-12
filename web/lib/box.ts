import { createHash, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";

// The receiving side of the stream box: auth, batch validation, and the one transaction that lands a batch.
// No "@/" imports and no module-level pool, so the root node tests can import this file directly.

export type Db = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
  connect?: () => Promise<any>;
};
export type Plan = { slots: number; sources: { id: string; url: string; priority: number; enabled: boolean }[] };
type NameSource = "transcript" | "caption" | "voiceprint";
export type IngestBatch = {
  box_id: string;
  heartbeat?: { at: string; [k: string]: unknown };
  sessions: {
    id: string; source_id: string; video_id: string; status: "starting" | "live" | "stopped" | "error";
    started_at: string | null; ended_at: string | null; error: string | null; asr_model: string | null;
  }[];
  speakers: {
    session_id: string; speaker_id: string; merged_into: string | null; name: string | null; role: string | null;
    name_source: NameSource | null; confidence: number | null; evidence: string | null;
    /** A voice that is reading promos or idents, for as long as that is most of what it says. Absent from a box older than this field. */
    promo?: boolean;
  }[];
  // A speaker's voiceprint, sent when it changed; n is how many diarization windows it averages.
  voices: { session_id: string; speaker_id: string; n: number; embedding: number[] }[];
  // The caption crop that named a speaker, as base64 JPEG, sent once per speaker and caption frame.
  captions: { session_id: string; speaker_id: string; frame_id: number; jpeg_b64: string }[];
  turns: { session_id: string; seq: number; t0: number; t1: number; speaker_id: string | null; text: string }[];
};

export type BoxHealth =
  | { ok: true; boxId: string; ageS: number; slotsUsed: number | null; maxSlots: number | null; outboxDepth: number | null; version: string | null }
  | { ok: false; error: string };

export const BOX_STALE_S = 60;

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The box pushes a heartbeat every 15 s; the newest box_status row says whether it is up. */
export async function boxHealth(db: Db): Promise<BoxHealth> {
  const r = (await db.query(
    `select box_id, payload, extract(epoch from now() - received_at)::int as age from box_status order by received_at desc limit 1`,
  )).rows[0];
  if (!r) return { ok: false, error: "never heard from it" };
  if (r.age > BOX_STALE_S) return { ok: false, error: `last heard ${r.age} s ago` };
  const p = r.payload ?? {};
  return {
    ok: true, boxId: r.box_id, ageS: r.age, slotsUsed: num(p.slots_used), maxSlots: num(p.max_slots),
    outboxDepth: num(p.outbox_depth), version: typeof p.version === "string" ? p.version : null,
  };
}

/** A person named before, with the voiceprint of the session that heard them longest. */
export type KnownVoice = { name: string; role: string | null; embedding: number[]; n: number };

// A voiceprint of fewer windows than this is too thin to recognise anyone by.
const KNOWN_MIN_N = 5;
const KNOWN_MAX = 1000;

/** The voices the box may name a speaker by: one per person, the most recently heard first. */
export async function knownVoices(db: Db): Promise<KnownVoice[]> {
  const { rows } = await db.query(
    `select name, role, embedding, n from (
       select distinct on (pid) pid, e.name, vp.embedding, vp.n, vp.created_at,
         (select role from stream_speakers where entity_id = pid and role is not null and retracted_at is null order by updated_at desc limit 1) as role
       from (select coalesce(c.canonical, v.person_id) as pid, v.embedding, v.n, v.created_at
             from voiceprints v left join entity_canonical c on c.id = v.person_id where v.n >= $1) vp
       join entities e on e.id = vp.pid
       order by pid, vp.n desc) known
     order by created_at desc limit $2`,
    [KNOWN_MIN_N, KNOWN_MAX],
  );
  return rows.map((r: { name: string; role: string | null; embedding: number[]; n: number }) => ({ name: r.name, role: r.role, embedding: r.embedding.map(Number), n: r.n }));
}

export const MAX_TURNS = 500;
const MAX_EMBEDDING = 1024;
// A crop is a strip of a 720p frame, about 30 kB; this is far above any real one.
const MAX_CAPTION_B64 = 700_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ["starting", "live", "stopped", "error"];
const NAME_SOURCES = ["transcript", "caption", "voiceprint"];

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time check of "Bearer <token>"; 'unset' when the server has no token configured. */
export function boxAuth(header: string | null, token: string | undefined): "ok" | "unset" | "denied" {
  // A token of only whitespace is a misconfiguration, not a secret: fail closed.
  if (!token || token.trim() === "") return "unset";
  if (header === null) return "denied";
  return timingSafeEqual(digest(header), digest(`Bearer ${token}`)) ? "ok" : "denied";
}

type Parsed = { ok: true; batch: IngestBatch } | { ok: false; status: 400 | 413; error: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isDate = (v: unknown) => isStr(v) && !Number.isNaN(Date.parse(v));

class Bad extends Error {}

export function parseBatch(json: unknown): Parsed {
  try {
    return { ok: true, batch: parse(json) };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, status: e.message.startsWith("too many turns") ? 413 : 400, error: e.message };
    throw e;
  }
}

function parse(json: unknown): IngestBatch {
  const bad = (m: string): never => { throw new Bad(m); };
  if (!isObj(json)) bad("body must be a JSON object");
  const j = json as Record<string, unknown>;
  if (!isStr(j.box_id) || j.box_id === "") bad("box_id must be a non-empty string");

  const list = (key: string): Record<string, unknown>[] => {
    const v = j[key] ?? [];
    if (!Array.isArray(v)) bad(`${key} must be an array`);
    return v as Record<string, unknown>[];
  };
  const row = (key: string, i: number, v: unknown) => {
    if (!isObj(v)) bad(`${key}[${i}] must be an object`);
    return v as Record<string, unknown>;
  };
  const uuid = (key: string, i: number, field: string, v: unknown) => {
    if (!isStr(v) || !UUID.test(v)) bad(`${key}[${i}].${field} must be a uuid`);
  };
  const optStr = (key: string, i: number, r: Record<string, unknown>, field: string) => {
    if (r[field] != null && !isStr(r[field])) bad(`${key}[${i}].${field} must be a string or null`);
    return (r[field] ?? null) as string | null;
  };

  const rawTurns = list("turns");
  if (rawTurns.length > MAX_TURNS) bad(`too many turns: ${rawTurns.length} (at most ${MAX_TURNS})`);

  let heartbeat: IngestBatch["heartbeat"];
  if (j.heartbeat != null) {
    if (!isObj(j.heartbeat) || !isDate(j.heartbeat.at)) bad("heartbeat.at must be a timestamp");
    heartbeat = j.heartbeat as IngestBatch["heartbeat"];
  }

  const sessions = list("sessions").map((v, i) => {
    const r = row("sessions", i, v);
    uuid("sessions", i, "id", r.id);
    for (const f of ["source_id", "video_id"]) if (!isStr(r[f]) || r[f] === "") bad(`sessions[${i}].${f} must be a non-empty string`);
    if (!isStr(r.status) || !STATUSES.includes(r.status)) bad(`sessions[${i}].status must be one of ${STATUSES.join(", ")}`);
    for (const f of ["started_at", "ended_at"]) if (r[f] != null && !isDate(r[f])) bad(`sessions[${i}].${f} must be a timestamp or null`);
    return {
      id: r.id as string, source_id: r.source_id as string, video_id: r.video_id as string,
      status: r.status as IngestBatch["sessions"][number]["status"],
      started_at: (r.started_at ?? null) as string | null, ended_at: (r.ended_at ?? null) as string | null,
      error: optStr("sessions", i, r, "error"), asr_model: optStr("sessions", i, r, "asr_model"),
    };
  });

  const speakers = list("speakers").map((v, i) => {
    const r = row("speakers", i, v);
    uuid("speakers", i, "session_id", r.session_id);
    if (!isStr(r.speaker_id) || r.speaker_id === "") bad(`speakers[${i}].speaker_id must be a non-empty string`);
    if (r.name_source != null && !NAME_SOURCES.includes(r.name_source as string)) bad(`speakers[${i}].name_source must be transcript, caption, voiceprint or null`);
    if (r.confidence != null && !(typeof r.confidence === "number" && r.confidence >= 0 && r.confidence <= 1)) bad(`speakers[${i}].confidence must be a number between 0 and 1 or null`);
    return {
      session_id: r.session_id as string, speaker_id: r.speaker_id as string,
      merged_into: optStr("speakers", i, r, "merged_into"), name: optStr("speakers", i, r, "name"), role: optStr("speakers", i, r, "role"),
      name_source: (r.name_source ?? null) as NameSource | null,
      confidence: (r.confidence ?? null) as number | null, evidence: optStr("speakers", i, r, "evidence"),
      promo: r.promo === true,
    };
  });

  const voices = list("voices").map((v, i) => {
    const r = row("voices", i, v);
    uuid("voices", i, "session_id", r.session_id);
    if (!isStr(r.speaker_id) || r.speaker_id === "") bad(`voices[${i}].speaker_id must be a non-empty string`);
    if (!Number.isInteger(r.n) || (r.n as number) < 1) bad(`voices[${i}].n must be an integer >= 1`);
    const e = r.embedding;
    if (!Array.isArray(e) || e.length < 1 || e.length > MAX_EMBEDDING || !e.every((x) => typeof x === "number" && Number.isFinite(x))) {
      bad(`voices[${i}].embedding must be 1 to ${MAX_EMBEDDING} finite numbers`);
    }
    return { session_id: r.session_id as string, speaker_id: r.speaker_id as string, n: r.n as number, embedding: e as number[] };
  });

  const captions = list("captions").map((v, i) => {
    const r = row("captions", i, v);
    uuid("captions", i, "session_id", r.session_id);
    if (!isStr(r.speaker_id) || r.speaker_id === "") bad(`captions[${i}].speaker_id must be a non-empty string`);
    if (!Number.isInteger(r.frame_id) || (r.frame_id as number) < 1) bad(`captions[${i}].frame_id must be an integer >= 1`);
    // "/9j/" is base64 for the JPEG magic bytes ff d8 ff.
    if (!isStr(r.jpeg_b64) || r.jpeg_b64.length > MAX_CAPTION_B64 || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(r.jpeg_b64)) bad(`captions[${i}].jpeg_b64 must be a base64 JPEG`);
    return { session_id: r.session_id as string, speaker_id: r.speaker_id as string, frame_id: r.frame_id as number, jpeg_b64: r.jpeg_b64 as string };
  });

  const turns = rawTurns.map((v, i) => {
    const r = row("turns", i, v);
    uuid("turns", i, "session_id", r.session_id);
    if (!Number.isInteger(r.seq) || (r.seq as number) < 1) bad(`turns[${i}].seq must be an integer >= 1`);
    if (typeof r.t0 !== "number" || !Number.isFinite(r.t0)) bad(`turns[${i}].t0 must be a finite number`);
    if (typeof r.t1 !== "number" || !Number.isFinite(r.t1) || r.t1 < (r.t0 as number)) bad(`turns[${i}].t1 must be a finite number >= t0`);
    if (!isStr(r.text) || r.text === "") bad(`turns[${i}].text must be a non-empty string`);
    return {
      session_id: r.session_id as string, seq: r.seq as number, t0: r.t0 as number, t1: r.t1 as number,
      speaker_id: optStr("turns", i, r, "speaker_id"), text: r.text as string,
    };
  });

  return { box_id: j.box_id as string, heartbeat, sessions, speakers, voices, captions, turns };
}

/** The batch is well-formed but names something Fiber does not have; the route answers 400. */
export class BatchRejected extends Error {}

export async function loadPlan(db: Db, boxId = "monash"): Promise<Plan> {
  const slots = (await db.query(`select slots from box_settings where box_id = $1`, [boxId])).rows[0]?.slots ?? 2;
  const { rows } = await db.query(
    `select id, url, coalesce(stream_priority, tier) as priority, (stream_enabled and speech) as enabled
     from sources where kind = 'stream' order by coalesce(stream_priority, tier), id`,
  );
  return { slots, sources: rows.map((r) => ({ id: r.id, url: r.url, priority: Number(r.priority), enabled: r.enabled })) };
}

/** Lands one batch in a single transaction. Turns are write-once; sessions and speakers take the newest state. */
export async function applyBatch(pool: Pool, batch: IngestBatch): Promise<{ turns: number }> {
  const c = await pool.connect();
  try {
    await c.query("begin");

    for (const s of batch.sessions) {
      const src = await c.query(`select 1 from sources where id = $1 and kind = 'stream'`, [s.source_id]);
      if (src.rowCount === 0) throw new BatchRejected(`session ${s.id}: unknown source ${s.source_id}`);
      await c.query(
        `insert into stream_sessions (id, source_id, video_id, status, started_at, ended_at, error, asr_model)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (id) do update set source_id = excluded.source_id, video_id = excluded.video_id,
           status = case when stream_sessions.status in ('stopped', 'error') and excluded.status not in ('stopped', 'error')
             then stream_sessions.status else excluded.status end,
           error = case when stream_sessions.status in ('stopped', 'error') and excluded.status not in ('stopped', 'error')
             then stream_sessions.error else excluded.error end,
           started_at = coalesce(stream_sessions.started_at, excluded.started_at),
           ended_at = coalesce(stream_sessions.ended_at, excluded.ended_at),
           asr_model = excluded.asr_model`,
        [s.id, s.source_id, s.video_id, s.status, s.started_at, s.ended_at, s.error, s.asr_model],
      );
    }

    const known = new Set<string>(
      (await c.query(`select id from stream_sessions where id = any($1::uuid[])`, [[...new Set([...batch.speakers, ...batch.voices, ...batch.captions, ...batch.turns].map((x) => x.session_id))]])).rows.map((r: { id: string }) => r.id),
    );

    for (const sp of batch.speakers) {
      if (!known.has(sp.session_id)) throw new BatchRejected(`speaker ${sp.session_id}/${sp.speaker_id}: unknown session`);
      // A human edit or a retraction outranks the box; a changed name drops the entity link for Plan 2 to redo.
      // A batch that arrives late never undoes a merge, and never replaces a name (and its role, evidence, confidence
      // and method) with none. A voice that is reading promos keeps its name but not its person: it is hidden until it
      // speaks live.
      await c.query(
        `insert into stream_speakers (session_id, label, name, role, evidence, confidence, merged_into, method, promo)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (session_id, label) do update set
           entity_id = case when excluded.promo or stream_speakers.name is distinct from coalesce(excluded.name, stream_speakers.name) then null else stream_speakers.entity_id end,
           link_confidence = case when excluded.promo or stream_speakers.name is distinct from coalesce(excluded.name, stream_speakers.name) then null else stream_speakers.link_confidence end,
           promo = excluded.promo,
           name = coalesce(excluded.name, stream_speakers.name),
           role = case when excluded.name is null and stream_speakers.name is not null then stream_speakers.role else excluded.role end,
           evidence = case when excluded.name is null and stream_speakers.name is not null then stream_speakers.evidence else excluded.evidence end,
           confidence = case when excluded.name is null and stream_speakers.name is not null then stream_speakers.confidence else excluded.confidence end,
           method = case when excluded.name is null and stream_speakers.name is not null then stream_speakers.method else excluded.method end,
           merged_into = coalesce(excluded.merged_into, stream_speakers.merged_into), updated_at = now()
         where stream_speakers.method is distinct from 'human' and stream_speakers.retracted_at is null`,
        [sp.session_id, sp.speaker_id, sp.name, sp.role, sp.evidence, sp.confidence, sp.merged_into, sp.name_source, sp.promo ?? false],
      );
    }

    // What matchVoices compares with the people Fiber knows. A merged speaker's voice is folded into its survivor's.
    for (const v of batch.voices) {
      if (!known.has(v.session_id)) throw new BatchRejected(`voice ${v.session_id}/${v.speaker_id}: unknown session`);
      await c.query(
        `insert into session_voices (session_id, label, embedding, n) values ($1, $2, $3, $4)
         on conflict (session_id, label) do update set embedding = excluded.embedding, n = excluded.n, updated_at = now()
           where session_voices.n is distinct from excluded.n or session_voices.embedding is distinct from excluded.embedding`,
        [v.session_id, v.speaker_id, v.embedding, v.n],
      );
    }
    for (const cap of batch.captions) {
      if (!known.has(cap.session_id)) throw new BatchRejected(`caption ${cap.session_id}/${cap.speaker_id}: unknown session`);
      await c.query(
        `insert into speaker_captions (session_id, label, frame_id, image) values ($1, $2, $3, $4)
         on conflict (session_id, label) do update set frame_id = excluded.frame_id, image = excluded.image, created_at = now()
           where speaker_captions.frame_id is distinct from excluded.frame_id`,
        [cap.session_id, cap.speaker_id, cap.frame_id, Buffer.from(cap.jpeg_b64, "base64")],
      );
    }
    for (const sp of batch.speakers) {
      if (sp.merged_into === null) continue;
      await c.query(`delete from session_voices where session_id = $1 and label = $2`, [sp.session_id, sp.speaker_id]);
      await c.query(`delete from speaker_captions where session_id = $1 and label = $2`, [sp.session_id, sp.speaker_id]);
    }

    let turns = 0;
    for (const t of batch.turns) {
      if (!known.has(t.session_id)) throw new BatchRejected(`turn ${t.session_id}#${t.seq}: unknown session`);
      const r = await c.query(
        `insert into stream_segments (session_id, seq, t0, t1, text, speaker) values ($1, $2, $3, $4, $5, $6)
         on conflict (session_id, seq) do nothing`,
        [t.session_id, t.seq, t.t0, t.t1, t.text, t.speaker_id],
      );
      turns += r.rowCount ?? 0;
    }

    if (batch.heartbeat) {
      await c.query(
        `insert into box_status (box_id, at, payload) values ($1, $2, $3)
         on conflict (box_id) do update set at = excluded.at, payload = excluded.payload, received_at = now()`,
        [batch.box_id, batch.heartbeat.at, JSON.stringify(batch.heartbeat)],
      );
    }

    await c.query("commit");
    return { turns };
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
