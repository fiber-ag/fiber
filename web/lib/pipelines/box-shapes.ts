import type { Entity } from "./types.ts";

// The data shapes both box pipelines hand on. They follow stream/worker/src/contracts.ts, stream/speech/src/speech/events.py
// and stream/worker/db/migrations/.

export const SESSION: Entity = {
  name: "session",
  where: "box · sessions",
  fields: [
    { name: "id", type: "uuid", key: "pk" },
    { name: "kind", type: "live | video" },
    { name: "source_id", type: "text", key: "fk", ref: "source" },
    { name: "source_url", type: "text" },
    { name: "config", type: "jsonb", note: "what this run turns on: the picture, the kind of speaker pass, the naming calls" },
    { name: "status", type: "starting | live | degraded | stopped" },
  ],
};

export const AUDIO_FRAME: Entity = {
  name: "audio frame",
  where: "box · audio.raw",
  fields: [
    { name: "t", type: "float · s", note: "session clock" },
    { name: "samples", type: "int16[8000]", note: "0.5 s, 16 kHz mono" },
  ],
};

export const PICTURE: Entity = {
  name: "picture",
  where: "box · video.raw",
  fields: [
    { name: "t", type: "float · s", note: "session clock" },
    { name: "pixels", type: "rgb24 · 1280 × 720", note: "every source is scaled to this, so a region is the same pixels everywhere" },
  ],
};

export const ASR_SEGMENT: Entity = {
  name: "asr.segment",
  where: "event · speech → worker",
  fields: [
    { name: "t0", type: "float · s" },
    { name: "t1", type: "float · s" },
    { name: "text", type: "text" },
    { name: "words[]", type: "{ w, t0, t1, p }", note: "p is the word's probability" },
  ],
};

export const diarTurns = (window: string): Entity => ({
  name: "diar.turns",
  where: "event · speech → worker",
  fields: [
    { name: "window", type: "{ t0, t1 }", note: window },
    { name: "turns[]", type: "{ t0, t1, speaker_id }" },
    { name: "matches[]", type: "{ local, speaker_id, scores }", note: "why each voice got its id" },
  ],
});

export const SPEAKER_VOICES: Entity = {
  name: "speaker.voices",
  where: "event · speech → worker",
  fields: [
    { name: "voices[]", type: "{ speaker_id, n, embedding }", note: "each voice's print so far; n is how many windows it averages" },
  ],
};

export const SEGMENT: Entity = {
  name: "segment",
  where: "box · segments",
  fields: [
    { name: "session_id", type: "uuid", key: "fk", ref: "session" },
    { name: "t0", type: "float · s" },
    { name: "t1", type: "float · s" },
    { name: "text", type: "text" },
    { name: "words[]", type: "{ w, t0, t1, p, speaker_id }" },
  ],
};

export const CAPTION_FRAME: Entity = {
  name: "caption.frame",
  where: "event · speech → worker",
  fields: [
    { name: "t", type: "float · s" },
    { name: "ocr_text", type: "text", note: "what the reader saw in the band" },
    { name: "jpeg_b64", type: "base64 JPEG", note: "the caption band" },
    { name: "frame_b64", type: "base64 JPEG", note: "the whole picture it was cut from" },
  ],
};

export const CAPTION_READING: Entity = {
  name: "caption reading",
  where: "box · caption_readings",
  fields: [
    { name: "frame_id", type: "bigint", key: "fk", ref: "caption.frame" },
    { name: "kind", type: "person | headline | promo | other | none" },
    { name: "name", type: "text", note: "set when kind is person" },
    { name: "title", type: "text", note: "the role and organisation line under the name" },
  ],
};

export const CAPTION_SPAN: Entity = {
  name: "caption span",
  where: "box · caption_spans",
  fields: [
    { name: "name", type: "text" },
    { name: "t0", type: "float · s", note: "the caption came up" },
    { name: "t1", type: "float · s", note: "it went, or 8 s after its last reading" },
    { name: "shares", type: "jsonb", note: "seconds each speaker talked while it was up" },
    { name: "speaker_id", type: "text", key: "fk", ref: "speaker", note: "who talked most, if anyone" },
    { name: "status", type: "accepted | rejected" },
    { name: "reason", type: "text" },
  ],
};

export const VOICE_NAME: Entity = {
  name: "speaker",
  where: "box · speakers",
  updates: true,
  fields: [
    { name: "name", type: "text", note: "the known person's name" },
    { name: "name_source", type: "voiceprint" },
    { name: "name_confidence", type: "float · 0–1", note: "the voice similarity" },
  ],
};

export const NAME_PROPOSAL: Entity = {
  name: "name proposal",
  where: "box · name_proposals",
  fields: [
    { name: "speaker_id", type: "text", key: "fk", ref: "speaker" },
    { name: "name", type: "text" },
    { name: "role", type: "text" },
    { name: "confidence", type: "float · 0–1" },
    { name: "quote", type: "text", note: "the words offered as proof" },
    { name: "quote_verified", type: "boolean", note: "code found the quote" },
    { name: "status", type: "accepted | rejected" },
    { name: "reason", type: "text", note: "why it was rejected" },
  ],
};

export const speaker = (sources: string): Entity => ({
  name: "speaker",
  where: "box · speakers",
  fields: [
    { name: "speaker_id", type: "text", key: "pk", note: "S1, S2…" },
    { name: "name", type: "text", note: "null until named" },
    { name: "role", type: "text", note: "role and organisation: Asset Manager, JP Morgan" },
    { name: "name_confidence", type: "float · 0–1" },
    { name: "name_quote", type: "text", note: "the proof" },
    { name: "name_source", type: sources },
    { name: "name_frame_id", type: "bigint", key: "fk", ref: "caption.frame", note: "the picture a caption name was read from" },
    { name: "merged_into", type: "text", key: "fk", ref: "speaker" },
    { name: "voice", type: "real[]", note: "voiceprint of this voice in this session" },
  ],
});

export const TURN: Entity = {
  name: "turn",
  where: "box · outbox_turns",
  fields: [
    { name: "session_id", type: "uuid", key: "pk" },
    { name: "seq", type: "int", key: "pk", note: "gapless from 1" },
    { name: "t0", type: "float · s" },
    { name: "t1", type: "float · s" },
    { name: "speaker_id", type: "text", key: "fk", ref: "speaker" },
    { name: "text", type: "text" },
  ],
};

export const batch = (sessions: string, sessionsNote: string | undefined, nameSources: string): Entity => ({
  name: "ingest batch",
  where: "HTTPS · JSON",
  fields: [
    { name: "box_id", type: "text", note: "monash" },
    { name: "sessions[]", type: sessions, ...(sessionsNote ? { note: sessionsNote } : {}) },
    { name: "speakers[]", type: "{ session_id, speaker_id, name, role, name_source, confidence, evidence, merged_into, promo }", note: `every speaker, named or not; name_source is ${nameSources}` },
    { name: "voices[]", type: "{ session_id, speaker_id, n, embedding }", note: "voiceprints, sent when changed" },
    { name: "captions[]", type: "{ session_id, speaker_id, frame_id, jpeg_b64 }", note: "the whole picture a speaker's caption name was on, sent once" },
    { name: "turns[]", type: "{ session_id, seq, t0, t1, speaker_id, text }", note: "at most 500; sent whether or not the speaker has a name" },
    {
      name: "heartbeat",
      type: "{ slots_used, max_slots, outbox_depth, gpu_mem_used_mb, version, running[], waiting[], queued, videos_blocked }",
      note: "running[] is every session holding a slot, with its kind, its lag (live) or how far it has read (video)",
    },
  ],
});
