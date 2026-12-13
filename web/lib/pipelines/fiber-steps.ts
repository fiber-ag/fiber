import type { Entity, Step } from "./types.ts";

// The video's row, settled by the session that ran it.
const VIDEO_SETTLED: Entity = {
  name: "video",
  where: "Fiber · videos",
  table: "videos",
  updates: true,
  fields: [
    { name: "status", type: "fetched | error | pending", note: "fetched once the run is complete" },
    { name: "session_id", type: "uuid", key: "fk", ref: "stream_session", note: "the session that holds the transcript" },
    { name: "attempts", type: "int", note: "failed tries; the run is given up after 3" },
    { name: "error", type: "text", note: "why the last try ended" },
    { name: "title", type: "text" },
    { name: "channel", type: "text" },
    { name: "description", type: "text" },
    { name: "published_at", type: "timestamptz" },
    { name: "duration_s", type: "int" },
  ],
};

/**
 * What Fiber does with what the box pushes: the same steps for a live stream and a recorded video, which is why both
 * pipelines end with them. `video` changes only the words that differ for a video run. Fiber tables follow
 * db/migrations/ (checked by pipelines.test.ts).
 */
export function fiberSteps(video: boolean): Step[] {
  return [
    {
      id: "store",
      band: "fiber",
      role: "step",
      title: "Store",
      runs: "web · ingest route, one transaction",
      does: video
        ? "Upserts sessions, speakers, voiceprints and caption pictures and inserts each turn once, so a batch sent twice changes nothing. A video run's turns arrive only when the run is complete; its final status settles the video's row once: complete marks it fetched with the title, channel, description and upload time the box read, a failure counts one of three tries, and a refusal by YouTube or a stop counts none. A human edit or a retraction of a speaker outranks the box."
        : "Upserts sessions, speakers, voiceprints and caption pictures and inserts each turn once, so a batch sent twice changes nothing. A human edit or a retraction of a speaker outranks the box, and a changed name or a promo flag drops the speaker's link to a person.",
      produces: [
        {
          name: "stream_session",
          where: "Fiber · stream_sessions",
          table: "stream_sessions",
          fields: [
            { name: "id", type: "uuid", key: "pk" },
            { name: "source_id", type: "text", key: "fk", ref: "source" },
            { name: "video_id", type: "text" },
            { name: "kind", type: "live | video" },
            { name: "status", type: "starting | live | stopped | error" },
            { name: "started_at", type: "timestamptz", note: video ? "when the video was published: the clock for what was said when" : "wall clock at t = 0" },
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
            { name: "evidence", type: "text", note: "the quote, caption or description line that proves the name" },
            { name: "method", type: "transcript | caption | voiceprint | description | human" },
            { name: "merged_into", type: "text", key: "fk", ref: "stream_speaker" },
            { name: "promo", type: "boolean" },
          ],
        },
        ...(video ? [VIDEO_SETTLED] : []),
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
      id: "episodes",
      band: "fiber",
      role: "step",
      title: "Build episodes and spans",
      runs: "pipeline · buildStreamEpisodes (code, no LLM), each pass, 30 s apart",
      does: video
        ? "One episode per video run, titled with the video, made once the run is complete. Consecutive turns become spans of up to 600 characters, timed from the video's upload time, and names they mention are matched to entities."
        : "One episode per session. Consecutive turns become spans of up to 600 characters with a wall-clock time, and names they mention are matched to entities.",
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
      id: "noise",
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
      id: "link",
      band: "fiber",
      role: "step",
      title: "Link speakers to people",
      runs: "pipeline · matchVoices, assignSpeakers, storeVoiceprints (code, no LLM)",
      does: "Names a voice the box left unnamed when it matches a known person's voiceprint, then links each named speaker to a person: a name read off a caption or a video's description, or set by a human, may create the person; a name heard in the transcript links only to a person already known. Credits that person on the speaker's conversation spans and keeps the voiceprint of each person named by a caption or a human, never one named from a description. Promo voices are skipped; an unnamed speaker's spans carry only the voice label.",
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
      id: "extract",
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
  ];
}
