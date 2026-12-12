import type { Pipeline } from "./types.ts";

/**
 * The live-stream pipeline, from a YouTube stream to filed claims. Box shapes follow stream/worker/src/contracts.ts and
 * stream/worker/db/migrations/; Fiber tables follow db/migrations/ (checked by pipelines.test.ts).
 */
export const STREAM: Pipeline = {
  id: "stream",
  label: "Stream",
  summary: "A YouTube live stream becomes timed words, then speakers, then turns on the GPU box; Fiber turns those into claims.",
  steps: [
    {
      band: "box",
      role: "in",
      title: "YouTube live stream",
      runs: "Fiber → box · GET /api/box/plan, every 15 s",
      does: "Fiber's plan names the streams the box may run, in priority order. The box joins each live one at its live edge.",
      produces: [
        {
          name: "source",
          where: "Fiber · sources",
          table: "sources",
          fields: [
            { name: "id", type: "text", key: "pk", note: "bloomberg-live" },
            { name: "url", type: "text", note: "the channel's /live page" },
            { name: "stream_priority", type: "int", note: "lower runs first" },
            { name: "stream_enabled", type: "boolean" },
          ],
        },
      ],
    },
    {
      band: "box",
      role: "step",
      title: "Capture audio",
      runs: "speech · yt-dlp, ffmpeg",
      does: "Pulls the audio track only and decodes it. The session clock t counts seconds from the first sample.",
      produces: [
        {
          name: "audio frame",
          where: "box · audio.raw",
          fields: [
            { name: "t", type: "float · s", note: "session clock" },
            { name: "samples", type: "int16[8000]", note: "0.5 s, 16 kHz mono" },
          ],
        },
      ],
    },
    {
      band: "box",
      role: "step",
      title: "Transcribe",
      runs: "speech · Whisper large-v3 on the GPU",
      does: "Cuts the audio at a pause into 5 to 15 s chunks and turns each chunk into timed words.",
      produces: [
        {
          name: "asr.segment",
          where: "event · speech → worker",
          fields: [
            { name: "t0", type: "float · s" },
            { name: "t1", type: "float · s" },
            { name: "text", type: "text" },
            { name: "words[]", type: "{ w, t0, t1, p }", note: "p is the word's probability" },
          ],
        },
      ],
    },
    {
      band: "box",
      role: "step",
      title: "Separate speakers",
      runs: "speech · pyannote on the GPU, every 10 s",
      does: "Re-reads the last 60 s, finds who speaks when, and matches each voice to a session-wide id. Ids that turn out to be one voice are merged.",
      produces: [
        {
          name: "diar.turns",
          where: "event · speech → worker",
          fields: [
            { name: "window", type: "{ t0, t1 }", note: "the 60 s read" },
            { name: "turns[]", type: "{ t0, t1, speaker_id }" },
            { name: "matches[]", type: "{ local, speaker_id, scores }", note: "why each voice got its id" },
          ],
        },
        {
          name: "speaker.merged",
          where: "event · speech → worker",
          fields: [
            { name: "speaker_id", type: "text", note: "S7" },
            { name: "into", type: "text", note: "S2" },
            { name: "score", type: "float", note: "voice similarity" },
          ],
        },
      ],
    },
    {
      band: "box",
      role: "step",
      title: "Assign words to speakers",
      runs: "worker",
      does: "Gives every word the speaker whose turn overlaps it most, under the newest diarization.",
      produces: [
        {
          name: "segment",
          where: "box · segments",
          fields: [
            { name: "session_id", type: "uuid", key: "fk", ref: "session" },
            { name: "t0", type: "float · s" },
            { name: "t1", type: "float · s" },
            { name: "text", type: "text" },
            { name: "words[]", type: "{ w, t0, t1, p, speaker_id }" },
          ],
        },
      ],
    },
    {
      band: "box",
      role: "step",
      title: "Name speakers",
      runs: "worker · LLM on the transcript, vision on on-screen captions, known voices from GET /api/box/voices",
      does: "Proposes a name for each voice from what is said and shown; a judge keeps a name only when its quote proves it. A voice that clearly matches the voiceprint of a person Fiber named before takes that person's name. A voice whose words are mostly ones aired before is marked as reading promos.",
      produces: [
        {
          name: "speaker",
          where: "box · speakers",
          fields: [
            { name: "speaker_id", type: "text", key: "pk", note: "S1, S2…" },
            { name: "name", type: "text", note: "null until named" },
            { name: "role", type: "text", note: "role and organisation: Asset Manager, JP Morgan" },
            { name: "name_confidence", type: "float · 0–1" },
            { name: "name_quote", type: "text", note: "the proof" },
            { name: "name_source", type: "transcript | caption | voiceprint" },
            { name: "merged_into", type: "text", key: "fk", ref: "speaker" },
            { name: "voice", type: "real[]", note: "voiceprint of this voice in this session" },
            { name: "promo", type: "boolean", note: "reading promos or idents; lifted once the voice speaks live" },
          ],
        },
      ],
    },
    {
      band: "box",
      role: "step",
      title: "Settle into turns",
      runs: "worker · 90 s after a turn ends",
      does: "Once speaker labels stop changing, joins words into runs of one speaker under 600 characters. A settled turn is numbered and never changes.",
      produces: [
        {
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
        },
      ],
    },
    {
      band: "https",
      role: "step",
      title: "Push to Fiber",
      runs: "worker → POST /api/box/ingest, every 15 s",
      does: "Sends unsent turns in order, with every session and speaker, and each voiceprint that changed. Retries from the same point until Fiber accepts.",
      produces: [
        {
          name: "ingest batch",
          where: "HTTPS · JSON",
          fields: [
            { name: "box_id", type: "text", note: "monash" },
            { name: "sessions[]", type: "{ id, source_id, video_id, status, started_at }" },
            { name: "speakers[]", type: "{ session_id, speaker_id, name, role, name_source, confidence, evidence, merged_into, promo }", note: "every speaker, named or not" },
            { name: "voices[]", type: "{ session_id, speaker_id, n, embedding }", note: "voiceprints, sent when changed" },
            { name: "captions[]", type: "{ session_id, speaker_id, frame_id, jpeg_b64 }", note: "the whole picture a speaker's caption name was on, sent once" },
            { name: "turns[]", type: "{ session_id, seq, t0, t1, speaker_id, text }", note: "at most 500; sent whether or not the speaker has a name" },
            { name: "heartbeat", type: "{ slots_used, outbox_depth, running[] }" },
          ],
        },
      ],
    },
    {
      band: "fiber",
      role: "step",
      title: "Store",
      runs: "web · ingest route, one transaction",
      does: "Upserts sessions, speakers, voiceprints and caption pictures and inserts each turn once, so a batch sent twice changes nothing. A human edit or a retraction of a speaker outranks the box, and a changed name or a promo flag drops the speaker's link to a person.",
      produces: [
        {
          name: "stream_session",
          where: "Fiber · stream_sessions",
          table: "stream_sessions",
          fields: [
            { name: "id", type: "uuid", key: "pk" },
            { name: "source_id", type: "text", key: "fk", ref: "source" },
            { name: "video_id", type: "text" },
            { name: "status", type: "starting | live | stopped | error" },
            { name: "started_at", type: "timestamptz", note: "wall clock at t = 0" },
            { name: "ended_at", type: "timestamptz" },
          ],
        },
        {
          name: "stream_speaker",
          where: "Fiber · stream_speakers",
          table: "stream_speakers",
          fields: [
            { name: "session_id", type: "uuid", key: "pk" },
            { name: "label", type: "text", key: "pk", note: "S1" },
            { name: "name", type: "text" },
            { name: "role", type: "text" },
            { name: "confidence", type: "float · 0–1" },
            { name: "evidence", type: "text", note: "the quote or caption that proves the name" },
            { name: "method", type: "transcript | caption | voiceprint | human" },
            { name: "merged_into", type: "text", key: "fk", ref: "stream_speaker" },
            { name: "promo", type: "boolean" },
          ],
        },
        {
          name: "session_voice",
          where: "Fiber · session_voices",
          table: "session_voices",
          fields: [
            { name: "session_id", type: "uuid", key: "pk" },
            { name: "label", type: "text", key: "pk", note: "S1" },
            { name: "embedding", type: "real[]" },
            { name: "n", type: "int", note: "diarization windows averaged" },
          ],
        },
        {
          name: "speaker_caption",
          where: "Fiber · speaker_captions",
          table: "speaker_captions",
          fields: [
            { name: "session_id", type: "uuid", key: "pk" },
            { name: "label", type: "text", key: "pk" },
            { name: "frame_id", type: "bigint" },
            { name: "image", type: "bytea", note: "the picture the name was read from" },
          ],
        },
        {
          name: "box_status",
          where: "Fiber · box_status",
          table: "box_status",
          fields: [
            { name: "box_id", type: "text", key: "pk" },
            { name: "payload", type: "jsonb", note: "the newest heartbeat" },
            { name: "received_at", type: "timestamptz" },
          ],
        },
        {
          name: "stream_segment",
          where: "Fiber · stream_segments",
          table: "stream_segments",
          fields: [
            { name: "id", type: "bigint", key: "pk" },
            { name: "session_id", type: "uuid", key: "fk", ref: "stream_session" },
            { name: "seq", type: "int" },
            { name: "t0", type: "float · s" },
            { name: "t1", type: "float · s" },
            { name: "speaker", type: "text", note: "speaker label" },
            { name: "text", type: "text" },
          ],
        },
      ],
    },
    {
      band: "fiber",
      role: "step",
      title: "Build episodes and spans",
      runs: "pipeline · buildStreamEpisodes (code, no LLM), each pass, 30 s apart",
      does: "One episode per session. Consecutive turns become spans of up to 600 characters with a wall-clock time, and names they mention are matched to entities.",
      produces: [
        {
          name: "episode",
          where: "Fiber · episodes",
          table: "episodes",
          fields: [
            { name: "id", type: "bigint", key: "pk" },
            { name: "source_id", type: "text", key: "fk", ref: "source" },
            { name: "kind", type: "stream" },
            { name: "stream_session_id", type: "text", key: "fk", ref: "stream_session" },
            { name: "title", type: "text" },
          ],
        },
        {
          name: "span",
          where: "Fiber · spans",
          table: "spans",
          fields: [
            { name: "id", type: "bigint", key: "pk" },
            { name: "episode_id", type: "bigint", key: "fk", ref: "episode" },
            { name: "ord", type: "int", note: "order in the episode" },
            { name: "text", type: "text" },
            { name: "t0", type: "float · s" },
            { name: "t1", type: "float · s" },
            { name: "said_at", type: "timestamptz" },
            { name: "voice_label", type: "text", note: "speaker label" },
          ],
        },
        {
          name: "span_mention",
          where: "Fiber · span_mentions",
          table: "span_mentions",
          fields: [
            { name: "span_id", type: "bigint", key: "fk", ref: "span" },
            { name: "entity_id", type: "text", key: "fk", ref: "entity" },
            { name: "alias", type: "text", note: "the words matched" },
          ],
        },
      ],
    },
    {
      band: "fiber",
      role: "step",
      title: "Label noise",
      runs: "pipeline · noise agent (LLM, Haiku), up to 40 spans a call",
      does: "Labels every span so promos, replays and prompting stay out of claim extraction. Only spans labelled conversation go on.",
      produces: [
        {
          name: "span",
          where: "Fiber · spans",
          table: "spans",
          updates: true,
          fields: [{ name: "noise", type: "conversation | promo | prompting | replay | other" }],
        },
      ],
    },
    {
      band: "fiber",
      role: "step",
      title: "Link speakers to people",
      runs: "pipeline · matchVoices, assignSpeakers, storeVoiceprints (code, no LLM)",
      does: "Names a voice the box left unnamed when it matches a known person's voiceprint, then links each named speaker to a person: a name read off a caption or set by a human may create the person, a name heard in the transcript links only to a person already known. Credits that person on the speaker's conversation spans and keeps the voiceprint of each person named by a caption or a human. Promo voices are skipped; an unnamed speaker's spans carry only the voice label.",
      produces: [
        {
          name: "entity",
          where: "Fiber · entities",
          table: "entities",
          fields: [
            { name: "id", type: "text", key: "pk", note: "p:lisa-abramowicz" },
            { name: "type", type: "person" },
            { name: "name", type: "text" },
          ],
        },
        {
          name: "stream_speaker",
          where: "Fiber · stream_speakers",
          table: "stream_speakers",
          updates: true,
          fields: [
            { name: "entity_id", type: "text", key: "fk", ref: "entity" },
            { name: "link_confidence", type: "float · 0–1", note: "how sure the link to the person is" },
          ],
        },
        {
          name: "voiceprint",
          where: "Fiber · voiceprints",
          table: "voiceprints",
          fields: [
            { name: "person_id", type: "text", key: "fk", ref: "entity" },
            { name: "session", type: "uuid", note: "one voiceprint per person and session" },
            { name: "embedding", type: "real[]" },
          ],
        },
        {
          name: "span",
          where: "Fiber · spans",
          table: "spans",
          updates: true,
          fields: [
            { name: "person_id", type: "text", key: "fk", ref: "entity" },
            { name: "person_confidence", type: "float · 0–1" },
          ],
        },
      ],
    },
    {
      band: "fiber",
      role: "out",
      title: "Extract claims",
      runs: "pipeline · arguments agent (LLM, prompt stream-v4), one call per 180 s window",
      does: "Reads each window's conversation spans once a later turn has arrived or the session has ended, and files claims about the entities the spans mention. A speaker without a name still yields claims, filed with no person. Code drops a claim whose quote is not in its span, that names no known entity, or whose speaker is not the voice of the turn.",
      produces: [
        {
          name: "claim",
          where: "Fiber · claims",
          table: "claims",
          fields: [
            { name: "id", type: "bigint", key: "pk" },
            { name: "statement", type: "text" },
            { name: "kind", type: "prediction | fact | opinion" },
            { name: "stance", type: "bullish | bearish | neutral" },
            { name: "stance_entity_id", type: "text", key: "fk", ref: "entity" },
            { name: "certainty", type: "certain | likely | possible" },
            { name: "prediction", type: "jsonb", note: "price or event, when kind is prediction" },
            { name: "first_said_at", type: "timestamptz" },
          ],
        },
        {
          name: "edge",
          where: "Fiber · edges",
          table: "edges",
          fields: [
            { name: "src_id", type: "text", note: "entity or claim" },
            { name: "rel", type: "voices | evidenced_by | about", note: "person voices claim · claim evidenced by span · claim about entity" },
            { name: "dst_id", type: "text", note: "claim, span or entity" },
          ],
        },
      ],
    },
  ],
};
