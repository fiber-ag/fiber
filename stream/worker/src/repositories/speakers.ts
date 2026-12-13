import { Speaker, type Voice } from "../contracts";
import type { Queryable } from "../db";

interface Row {
  speaker_id: string;
  first_seen_t: number;
  last_seen_t: number;
  talk_s: number;
  merged_into: string | null;
  name: string | null;
  role: string | null;
  name_confidence: number | null;
  name_quote: string | null;
  name_call_id: string | null;
  name_source: "transcript" | "caption" | "voiceprint" | "description" | "thumbnail" | null;
  name_frame_id: string | null;
  promo: boolean;
}

const COLUMNS = "speaker_id, first_seen_t, last_seen_t, talk_s, merged_into, name, role, name_confidence, name_quote, name_call_id, name_source, name_frame_id, promo";
// The same columns read off the `s` alias of a self join.
const S_COLUMNS = COLUMNS.split(", ").map((c) => `s.${c}`).join(", ");
// bigint comes back as a string from pg.
const toNumber = (v: string | null): number | null => (v === null ? null : Number(v));
const toSpeaker = (row: Row): Speaker => Speaker.parse({ ...row, name_call_id: toNumber(row.name_call_id), name_frame_id: toNumber(row.name_frame_id) });

export async function upsert(
  db: Queryable,
  sessionId: string,
  input: { speakerId: string; firstSeenT: number; lastSeenT: number; talkS?: number },
): Promise<Speaker> {
  const { rows } = await db.query<Row>(
    `insert into speakers (session_id, speaker_id, first_seen_t, last_seen_t, talk_s)
     values ($1, $2, $3, $4, coalesce($5::float8, 0))
     on conflict (session_id, speaker_id) do update set
       first_seen_t = least(speakers.first_seen_t, excluded.first_seen_t),
       last_seen_t = greatest(speakers.last_seen_t, excluded.last_seen_t),
       talk_s = coalesce($5::float8, speakers.talk_s)
     returning ${COLUMNS}`,
    [sessionId, input.speakerId, input.firstSeenT, input.lastSeenT, input.talkS ?? null],
  );
  return toSpeaker(rows[0]!);
}

export async function markMerged(db: Queryable, sessionId: string, speakerId: string, into: string): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers set merged_into = $3 where session_id = $1 and speaker_id = $2 returning ${COLUMNS}`,
    [sessionId, speakerId, into],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

export interface NewName {
  name: string;
  role: string | null;
  confidence: number;
  quote: string;
  callId: number;
  /** What proved the name: a transcript line (the default), or a recording's description. */
  source?: "transcript" | "description" | "thumbnail";
}

/**
 * Writes an accepted proposal onto the speaker. The judge saw a roster read before the model call, and a merge can land
 * in between, so the write rechecks: it refuses a label merged away, a name held at equal or higher confidence, and
 * any caption name, which a transcript name never replaces. Null when nothing was written.
 */
export async function setName(db: Queryable, sessionId: string, speakerId: string, input: NewName): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers set name = $3, role = $4, name_confidence = $5, name_quote = $6, name_call_id = $7,
       name_source = $8, name_frame_id = null
     where session_id = $1 and speaker_id = $2 and merged_into is null and not promo and (name_source is null or name_source in ('transcript', 'description'))
       and (name is null or name_confidence < $5)
     returning ${COLUMNS}`,
    [sessionId, speakerId, input.name, input.role, input.confidence, input.quote, input.callId, input.source ?? "transcript"],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

/**
 * Writes a name the thumbnail settled (see thumbnailNames): onto a voice with no name, or over a transcript or
 * description name, whose spelling and role the thumbnail corrects. Never over a caption name, a known voice or a
 * promo voice, or onto a label merged away. Null when nothing was written.
 */
export async function setThumbnailName(
  db: Queryable, sessionId: string, speakerId: string, input: { name: string; role: string | null; confidence: number; quote: string },
): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers set name = $3, role = $4, name_confidence = $5, name_quote = $6, name_source = 'thumbnail', name_frame_id = null
     where session_id = $1 and speaker_id = $2 and merged_into is null and not promo
       and (name_source is null or name_source in ('transcript', 'description'))
     returning ${COLUMNS}`,
    [sessionId, speakerId, input.name, input.role, input.confidence, input.quote],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

/**
 * Names a speaker whose voice matches a person Fiber already knows. It outranks a transcript name and never replaces
 * a caption name; a better match to someone else replaces an earlier one. Null when nothing was written.
 */
export async function setVoiceName(db: Queryable, sessionId: string, speakerId: string, input: { name: string; role: string | null; similarity: number }): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers set name = $3, role = coalesce($4, case when lower(name) = lower($3) then role end),
       name_confidence = $5, name_quote = $6, name_call_id = null, name_source = 'voiceprint', name_frame_id = null
     where session_id = $1 and speaker_id = $2 and merged_into is null and not promo
       and (name_source is null or name_source in ('transcript', 'description') or (name_source = 'voiceprint' and lower(name) <> lower($3) and name_confidence < $5))
     returning ${COLUMNS}`,
    [sessionId, speakerId, input.name, input.role, input.similarity, `voice match ${input.similarity.toFixed(2)} to ${input.name}`],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

const RANK = (alias: string): string => `(case ${alias}.name_source when 'caption' then 3 when 'voiceprint' then 2 else 1 end)`;

export interface NewCaptionName {
  name: string;
  role: string | null;
  share: number;
  text: string;
  frameId: number;
}

/**
 * Writes a caption name onto the speaker; name_confidence holds the span's share. A caption name always replaces a
 * transcript name; between two caption names the higher share wins and equal keeps the current one. A caption with no
 * title line keeps the role already held for the same name. Refuses a label merged away. Null when nothing was written.
 */
export async function setCaptionName(db: Queryable, sessionId: string, speakerId: string, input: NewCaptionName): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers set name = $3, role = coalesce($4, case when lower(name) = lower($3) then role end),
       name_confidence = $5, name_quote = $6, name_call_id = null, name_source = 'caption', name_frame_id = $7
     where session_id = $1 and speaker_id = $2 and merged_into is null and not promo
       and (name_source is distinct from 'caption' or name_confidence < $5)
     returning ${COLUMNS}`,
    [sessionId, speakerId, input.name, input.role, input.share, input.text, input.frameId],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

/** The role and organisation a later caption shows for a caption name that came without them. Null when nothing was written. */
export async function fillRole(db: Queryable, sessionId: string, speakerId: string, role: string): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers set role = $3 where session_id = $1 and speaker_id = $2 and merged_into is null and name_source = 'caption' and role is null
     returning ${COLUMNS}`,
    [sessionId, speakerId, role],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

/**
 * On a merge the survivor takes the absorbed speaker's name when its source ranks higher (caption, then known voice,
 * then transcript), or when both come from the same source and the absorbed one is more confident. Null when nothing changed.
 */
export async function inheritName(db: Queryable, sessionId: string, from: string, into: string): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers s set name = f.name, role = f.role, name_confidence = f.name_confidence, name_quote = f.name_quote,
       name_call_id = f.name_call_id, name_source = f.name_source, name_frame_id = f.name_frame_id
     from speakers f
     where s.session_id = $1 and s.speaker_id = $3 and f.session_id = $1 and f.speaker_id = $2
       and f.name is not null and not s.promo
       and (s.name is null
         or ${RANK('f')} > ${RANK('s')}
         or (f.name_source is not distinct from s.name_source and f.name_confidence > s.name_confidence))
     returning ${S_COLUMNS}`,
    [sessionId, from, into],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

export async function setVoices(db: Queryable, sessionId: string, voices: Voice[]): Promise<void> {
  for (const v of voices) {
    await db.query(`update speakers set voice = $3, voice_n = $4 where session_id = $1 and speaker_id = $2`, [sessionId, v.speaker_id, v.embedding, v.n]);
  }
}

/** Adds a speaker's judged words, and those of them that were aired before; answers both totals. */
export async function countWords(db: Queryable, sessionId: string, speakerId: string, judged: number, aired: number): Promise<{ judged: number; aired: number } | null> {
  const { rows } = await db.query<{ judged: number; aired: number }>(
    `update speakers set judged_words = judged_words + $3, aired_words = aired_words + $4 where session_id = $1 and speaker_id = $2
     returning judged_words as judged, aired_words as aired`,
    [sessionId, speakerId, judged, aired],
  );
  return rows[0] ?? null;
}

/** Sets whether a voice is a promo voice. While it is one nothing names it; a name it already has stays. Null when unchanged. */
export async function setPromo(db: Queryable, sessionId: string, speakerId: string, promo: boolean): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(
    `update speakers set promo = $3 where session_id = $1 and speaker_id = $2 and promo <> $3 returning ${COLUMNS}`,
    [sessionId, speakerId, promo],
  );
  return rows[0] ? toSpeaker(rows[0]) : null;
}

/** The voiceprints of the speakers still standing; a merged one's voice is already folded into its survivor's. */
export async function voices(db: Queryable, sessionId: string): Promise<Voice[]> {
  const { rows } = await db.query<Voice>(
    `select speaker_id, voice_n as n, voice as embedding from speakers
     where session_id = $1 and voice is not null and merged_into is null order by first_seen_t asc, speaker_id asc`,
    [sessionId],
  );
  return rows;
}

export async function list(db: Queryable, sessionId: string): Promise<Speaker[]> {
  const { rows } = await db.query<Row>(`select ${COLUMNS} from speakers where session_id = $1 order by first_seen_t asc, speaker_id asc`, [sessionId]);
  return rows.map(toSpeaker);
}

export async function get(db: Queryable, sessionId: string, speakerId: string): Promise<Speaker | null> {
  const { rows } = await db.query<Row>(`select ${COLUMNS} from speakers where session_id = $1 and speaker_id = $2`, [sessionId, speakerId]);
  return rows[0] ? toSpeaker(rows[0]) : null;
}
