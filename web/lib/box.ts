import { createHash, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";

// The receiving side of the stream box: auth, batch validation, and the one transaction that lands a batch.
// No "@/" imports and no module-level pool, so the root node tests can import this file directly.

export type Db = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
  connect?: () => Promise<any>;
};
/** A link an operator queued (`fiber videos add`): the box runs it in a free slot. Listed while it waits and while it runs. */
export type PlanVideo = { video_id: string; source_id: string; url: string; images: boolean; requested_at: string | null };
export type Plan = { slots: number; sources: { id: string; url: string; priority: number; enabled: boolean }[]; videos: PlanVideo[] };
type NameSource = "transcript" | "caption" | "voiceprint" | "description" | "thumbnail";
/** A box on a picture, as fractions of its width and height from the top left. */
export type ImageBox = { x0: number; y0: number; x1: number; y1: number };
/** A person a video's thumbnail prints: name, role and handle as printed, and where the photo and the whole card are. */
export type ThumbnailPerson = { name: string; role: string | null; handle: string | null; moderator: boolean; photo: ImageBox | null; card: ImageBox | null };
/** What the box learned about a video when it looked it up. */
export type Media = { title: string | null; channel: string | null; channel_id: string | null; description: string | null; published_at: string | null; duration_s: number | null };
export type SessionKind = "live" | "video";
/** Why a video run ended without a transcript: it broke, YouTube refused the lookup, or the box was told to stop it. */
export type ErrorKind = "failed" | "blocked" | "stopped";
export type IngestBatch = {
  box_id: string;
  heartbeat?: { at: string; [k: string]: unknown };
  sessions: {
    id: string; source_id: string; video_id: string; status: "starting" | "live" | "stopped" | "error";
    started_at: string | null; ended_at: string | null; error: string | null; asr_model: string | null;
    /** 'live' from a box older than video runs. */
    kind: SessionKind;
    /** A video run whose whole-file speaker pass landed; only such a run is a transcript. */
    complete: boolean;
    error_kind: ErrorKind | null;
    media: Media | null;
    /** A video run's thumbnail and the people it prints, sent once after the run was named. */
    thumbnail: { jpeg_b64: string; people: ThumbnailPerson[] } | null;
    /** The cards a video run showed that print someone (a title slide, a speaker card), each with its picture and when it showed; [] from an older box. */
    cards: { t: number; jpeg_b64: string; people: ThumbnailPerson[] }[];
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
  | {
      ok: true; boxId: string; ageS: number; slotsUsed: number | null; maxSlots: number | null; outboxDepth: number | null; version: string | null;
      /** Set while YouTube refuses the box's downloads and it holds video runs back: when it will try the next one. */
      videosBlockedUntil: string | null;
    }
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
    videosBlockedUntil: isDate(p.videos_blocked?.next_attempt_at) ? p.videos_blocked.next_attempt_at : null,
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
const NAME_SOURCES = ["transcript", "caption", "voiceprint", "description", "thumbnail"];
// A 1280x720 thumbnail is about 200 kB.
const MAX_THUMBNAIL_B64 = 3_000_000;
const MAX_THUMBNAIL_PEOPLE = 20;
// The box reads at most 8 cards a run; more is not a box this code knows.
const MAX_CARDS = 12;
const JPEG_B64 = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/;
const KINDS = ["live", "video"];
const ERROR_KINDS = ["failed", "blocked", "stopped"];
const MAX_DESCRIPTION = 20_000;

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
    if (r.kind != null && !KINDS.includes(r.kind as string)) bad(`sessions[${i}].kind must be live or video`);
    if (r.error_kind != null && !ERROR_KINDS.includes(r.error_kind as string)) bad(`sessions[${i}].error_kind must be failed, blocked, stopped or null`);
    let media: Media | null = null;
    if (r.media != null) {
      if (!isObj(r.media)) bad(`sessions[${i}].media must be an object or null`);
      const m = r.media as Record<string, unknown>;
      const text = (f: string, max: number) => {
        if (m[f] != null && !isStr(m[f])) bad(`sessions[${i}].media.${f} must be a string or null`);
        return m[f] == null ? null : (m[f] as string).slice(0, max);
      };
      if (m.published_at != null && !isDate(m.published_at)) bad(`sessions[${i}].media.published_at must be a timestamp or null`);
      if (m.duration_s != null && !(typeof m.duration_s === "number" && Number.isFinite(m.duration_s) && m.duration_s >= 0)) bad(`sessions[${i}].media.duration_s must be a number >= 0 or null`);
      media = {
        title: text("title", 500), channel: text("channel", 200), channel_id: text("channel_id", 100), description: text("description", MAX_DESCRIPTION),
        published_at: (m.published_at ?? null) as string | null, duration_s: m.duration_s == null ? null : Math.round(m.duration_s as number),
      };
    }
    /** A picture of printed people (the thumbnail, or a card the video showed) at path, checked as the thumbnail always was. */
    const printed = (path: string, v: unknown): { jpeg_b64: string; people: ThumbnailPerson[] } => {
      const t = v as Record<string, unknown>;
      if (!isObj(t)) bad(`${path} must be an object`);
      // "/9j/" is base64 for the JPEG magic bytes ff d8 ff.
      if (!isStr(t.jpeg_b64) || t.jpeg_b64.length > MAX_THUMBNAIL_B64 || !JPEG_B64.test(t.jpeg_b64)) bad(`${path}.jpeg_b64 must be a base64 JPEG`);
      if (!Array.isArray(t.people) || t.people.length > MAX_THUMBNAIL_PEOPLE) bad(`${path}.people must be an array of at most ${MAX_THUMBNAIL_PEOPLE}`);
      const where = (k: number, f: string) => `${path}.people[${k}].${f}`;
      const box = (k: number, f: string, v: unknown): ImageBox | null => {
        if (v == null) return null;
        const b = v as Record<string, unknown>;
        const ok = isObj(b) && ["x0", "y0", "x1", "y1"].every((c) => typeof b[c] === "number" && (b[c] as number) >= 0 && (b[c] as number) <= 1)
          && (b.x0 as number) < (b.x1 as number) && (b.y0 as number) < (b.y1 as number);
        if (!ok) bad(`${where(k, f)} must be a box of fractions with x0 < x1 and y0 < y1, or null`);
        return { x0: b.x0 as number, y0: b.y0 as number, x1: b.x1 as number, y1: b.y1 as number };
      };
      const people = (t.people as unknown[]).map((p, k): ThumbnailPerson => {
        if (!isObj(p)) bad(`${path}.people[${k}] must be an object`);
        const o = p as Record<string, unknown>;
        if (!isStr(o.name) || o.name.trim() === "") bad(`${where(k, "name")} must be a non-empty string`);
        for (const f of ["role", "handle"]) if (o[f] != null && !isStr(o[f])) bad(`${where(k, f)} must be a string or null`);
        return {
          name: (o.name as string).trim().slice(0, 200), role: o.role == null ? null : (o.role as string).slice(0, 300),
          handle: o.handle == null ? null : (o.handle as string).slice(0, 50), moderator: o.moderator === true,
          photo: box(k, "photo", o.photo), card: box(k, "card", o.card),
        };
      });
      return { jpeg_b64: t.jpeg_b64 as string, people };
    };
    if (r.thumbnail != null && !isObj(r.thumbnail)) bad(`sessions[${i}].thumbnail must be an object or null`);
    const thumbnail = r.thumbnail == null ? null : printed(`sessions[${i}].thumbnail`, r.thumbnail);
    if (r.cards != null && (!Array.isArray(r.cards) || r.cards.length > MAX_CARDS)) bad(`sessions[${i}].cards must be an array of at most ${MAX_CARDS}`);
    const cards = ((r.cards ?? []) as unknown[]).map((c, k) => {
      const path = `sessions[${i}].cards[${k}]`;
      const t = (c as Record<string, unknown> | null)?.t;
      if (!(typeof t === "number" && Number.isFinite(t) && t >= 0)) bad(`${path}.t must be a number >= 0`);
      return { t: t as number, ...printed(path, c) };
    });
    return {
      kind: (r.kind ?? "live") as SessionKind, complete: r.complete === true, error_kind: (r.error_kind ?? null) as ErrorKind | null, media, thumbnail, cards,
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
    if (r.name_source != null && !NAME_SOURCES.includes(r.name_source as string)) bad(`speakers[${i}].name_source must be transcript, caption, voiceprint, description, thumbnail or null`);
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

const VIDEO_MAX_ATTEMPTS = 3;
const FINAL = ["stopped", "error"];

export async function loadPlan(db: Db, boxId = "monash"): Promise<Plan> {
  const slots = (await db.query(`select slots from box_settings where box_id = $1`, [boxId])).rows[0]?.slots ?? 2;
  const { rows } = await db.query(
    `select id, url, coalesce(stream_priority, tier) as priority, (stream_enabled and speech) as enabled
     from sources where kind = 'stream' order by coalesce(stream_priority, tier), id`,
  );
  // The same list as PLAN_VIDEOS_SQL in src/videos/links.ts: links waiting for a run or a retry, oldest request first.
  const videos = (await db.query(
    `select v.video_id, v.source_id, 'https://www.youtube.com/watch?v=' || v.video_id as url, v.images, v.requested_at
     from videos v
     where v.origin = 'link' and (v.status = 'pending' or (v.status = 'error' and v.attempts < ${VIDEO_MAX_ATTEMPTS}))
     order by v.requested_at nulls last, v.video_id`,
  )).rows.map((v) => ({ video_id: v.video_id, source_id: v.source_id, url: v.url, images: v.images, requested_at: v.requested_at?.toISOString() ?? null }));
  return { slots, sources: rows.map((r) => ({ id: r.id, url: r.url, priority: Number(r.priority), enabled: r.enabled })), videos };
}

/**
 * One video run's session. It must be a run of a video Fiber holds. Its clock is the upload time, which every said_at is
 * counted from, as the captions path does. The first final status settles the video, once: a complete run is fetched
 * and takes the title, channel and description the box found; a broken one counts an attempt; one YouTube refused or
 * the box was told to stop counts none, so neither uses up the three tries. A cancelled video stays cancelled.
 */
async function applyVideoSession(c: Db, s: IngestBatch["sessions"][number]): Promise<void> {
  const v = (await c.query(`select published_at, requested_at from videos where video_id = $1 and source_id = $2`, [s.video_id, s.source_id])).rows[0];
  if (!v) throw new BatchRejected(`session ${s.id}: ${s.video_id} is not a queued video of ${s.source_id}`);
  const prev = (await c.query(`select status from stream_sessions where id = $1`, [s.id])).rows[0]?.status as string | undefined;
  // A run that stopped before its speakers were separated has no transcript worth keeping: it ended in error.
  const fetched = s.status === "stopped" && s.complete;
  const status = s.status === "stopped" && !s.complete ? "error" : s.status;
  const error = s.error ?? (status === "error" ? "ended before its speakers were separated" : null);
  await c.query(
    `insert into stream_sessions (id, source_id, video_id, kind, status, started_at, ended_at, error, asr_model)
     values ($1, $2, $3, 'video', $4, $5, $6, $7, $8)
     on conflict (id) do update set
       status = case when stream_sessions.status in ('stopped', 'error') then stream_sessions.status else excluded.status end,
       error = case when stream_sessions.status in ('stopped', 'error') then stream_sessions.error else excluded.error end,
       -- The box sends a session before it has looked the video up, so the upload time can arrive in a later batch
       -- than the row: when it does it replaces the stand-in clock. No episode is built before the run is fetched.
       started_at = coalesce($9::timestamptz, stream_sessions.started_at, excluded.started_at),
       ended_at = coalesce(stream_sessions.ended_at, excluded.ended_at),
       asr_model = excluded.asr_model`,
    [s.id, s.source_id, s.video_id, status, s.media?.published_at ?? v.published_at ?? v.requested_at ?? s.started_at, s.ended_at, error, s.asr_model, s.media?.published_at ?? null],
  );
  if (s.thumbnail) {
    await c.query(
      `insert into video_thumbnails (session_id, image, people) values ($1, $2, $3)
       on conflict (session_id) do update set image = excluded.image, people = excluded.people, created_at = now()`,
      [s.id, Buffer.from(s.thumbnail.jpeg_b64, "base64"), JSON.stringify(s.thumbnail.people)],
    );
  }
  for (const card of s.cards ?? []) {
    await c.query(
      `insert into video_cards (session_id, t, image, people) values ($1, $2, $3, $4)
       on conflict (session_id, t) do update set image = excluded.image, people = excluded.people, created_at = now()`,
      [s.id, card.t, Buffer.from(card.jpeg_b64, "base64"), JSON.stringify(card.people)],
    );
  }
  if (!FINAL.includes(status) || FINAL.includes(prev ?? "")) return;
  const open = `video_id = $1 and source_id = $2 and status not in ('fetched', 'cancelled')`;
  if (fetched) {
    // A video run again (fiber videos rerun) still holds its earlier session until this one is fetched.
    const earlier = (await c.query(`select session_id from videos where ${open}`, [s.video_id, s.source_id])).rows[0]?.session_id as string | null | undefined;
    await c.query(
      `update videos set status = 'fetched', session_id = $3, error = null, title = coalesce($4, title), channel = coalesce($5, channel),
         description = coalesce($6, description), published_at = coalesce($7, published_at), duration_s = coalesce($8, duration_s)
       where ${open}`,
      [s.video_id, s.source_id, s.id, s.media?.title ?? null, s.media?.channel ?? null, s.media?.description ?? null, s.media?.published_at ?? null, s.media?.duration_s ?? null],
    );
    // The new run replaces the old one: what was extracted from the old run's windows is retracted, and the new run's
    // windows are argued afresh. The old session stays as a record and is never argued again (pendingWindows).
    if (earlier && earlier !== s.id) {
      await c.query(
        `update claims set status = 'retracted'
         where status = 'live' and call_id in (
           select l.id from llm_calls l join episodes e on e.id::text = split_part(l.subject_id, ':', 1)
           where l.step = 'arguments' and l.subject_kind = 'window' and e.stream_session_id = $1)`,
        [earlier],
      );
    }
  } else if ((s.error_kind ?? "failed") === "failed") {
    await c.query(`update videos set status = 'error', attempts = attempts + 1, error = $3 where ${open}`, [s.video_id, s.source_id, (error ?? "the box reported an error").slice(0, 500)]);
  } else {
    await c.query(`update videos set error = $3 where ${open}`, [s.video_id, s.source_id, (error ?? s.error_kind ?? "").slice(0, 500)]);
  }
}

/** Lands one batch in a single transaction. Turns are write-once; sessions and speakers take the newest state. */
export async function applyBatch(pool: Pool, batch: IngestBatch): Promise<{ turns: number }> {
  const c = await pool.connect();
  try {
    await c.query("begin");

    for (const s of batch.sessions) {
      if (s.kind === "video") {
        await applyVideoSession(c, s);
        continue;
      }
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

    const found: { id: string; kind: SessionKind }[] = (await c.query(`select id, kind from stream_sessions where id = any($1::uuid[])`, [[...new Set([...batch.speakers, ...batch.voices, ...batch.captions, ...batch.turns].map((x) => x.session_id))]])).rows;
    const known = new Set<string>(found.map((r) => r.id));
    // A video run's turns go straight to episodes: marked windowed, poll's live windowing never turns them into items.
    const videoSessions = new Set<string>(found.filter((r) => r.kind === "video").map((r) => r.id));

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
        `insert into stream_segments (session_id, seq, t0, t1, text, speaker, windowed) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (session_id, seq) do nothing`,
        [t.session_id, t.seq, t.t0, t.t1, t.text, t.speaker_id, videoSessions.has(t.session_id)],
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
