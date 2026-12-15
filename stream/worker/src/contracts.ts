import { z } from "zod";

/**
 * Every shape that crosses a boundary: what speech sends, what the api answers,
 * what SSE carries. The frontend mirrors these by hand in lib/api/. snake_case
 * on the wire everywhere.
 *
 * One file on purpose: the frontend mirrors it line by line, so it may pass the 200 line limit.
 */

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export const Word = z.object({
  w: z.string(),
  t0: z.number(),
  t1: z.number(),
  p: z.number(),
  speaker_id: z.string().nullable(),
});
export type Word = z.infer<typeof Word>;

export const SpeechWord = Word.omit({ speaker_id: true });
export type SpeechWord = z.infer<typeof SpeechWord>;
export const SessionConfig = z.record(z.string(), z.unknown());

export const Turn = z.object({ t0: z.number(), t1: z.number(), speaker_id: z.string() });
export type Turn = z.infer<typeof Turn>;

// One local pyannote speaker of a window and how it resolved against the registry.
export const Match = z.object({
  local: z.string(),
  speech_s: z.number(),
  speaker_id: z.string().nullable(),
  scores: z.record(z.string(), z.number()),
  new: z.boolean(),
});
export type Match = z.infer<typeof Match>;

export const DiarWindow = z.object({ t0: z.number(), t1: z.number() });
export type DiarWindow = z.infer<typeof DiarWindow>;

export const Voice = z.object({ speaker_id: z.string(), n: z.number().int().positive(), embedding: z.array(z.number()).min(1) });
export type Voice = z.infer<typeof Voice>;

// What YouTube says about a video; the speech service reads it when it looks a recording up.
export const Media = z.object({
  title: z.string().nullable().default(null),
  channel: z.string().nullable().default(null),
  channel_id: z.string().nullable().default(null),
  description: z.string().nullable().default(null),
  chapters: z.array(z.object({ t0: z.number(), title: z.string() })).default([]),
  tags: z.array(z.string()).default([]),
  published_at: z.string().nullable().default(null),
  duration_s: z.number().nullable().default(null),
});
export type Media = z.infer<typeof Media>;

// A box on a picture, as fractions of its width and height from the top left.
export const ImageBox = z.object({ x0: z.number().min(0).max(1), y0: z.number().min(0).max(1), x1: z.number().min(0).max(1), y1: z.number().min(0).max(1) });
export type ImageBox = z.infer<typeof ImageBox>;

/** A person a video's thumbnail names: the name and role as printed, the face's box and the box of the whole card (face, name and role). */
export const ThumbnailPerson = z.object({
  name: z.string().min(1),
  role: z.string().nullable(),
  handle: z.string().nullable(),
  moderator: z.boolean(),
  photo: ImageBox.nullable(),
  card: ImageBox.nullable(),
});
export type ThumbnailPerson = z.infer<typeof ThumbnailPerson>;

export const SessionKind = z.enum(["live", "video"]);
export type SessionKind = z.infer<typeof SessionKind>;

// Why a video run ended without a transcript: it broke, YouTube refused the lookup, or the box was told to stop it.
export const ErrorKind = z.enum(["failed", "blocked", "stopped"]);
export type ErrorKind = z.infer<typeof ErrorKind>;

export const SpeechEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.started"),
    session_id: z.string(),
    started_at: z.string(),
    source: z.record(z.string(), z.string()),
    models: z.record(z.string(), z.string()),
    config: SessionConfig,
    // A video run only; a live session, or a speech image from before video runs, sends none.
    media: Media.nullish(),
  }),
  z.object({ type: z.literal("asr.segment"), t0: z.number(), t1: z.number(), text: z.string(), words: z.array(SpeechWord) }),
  z.object({
    type: z.literal("health"),
    t: z.number(),
    lag_s: z.number(),
    gpu_ms_asr: z.number(),
    // A speech image from before diarization omits it.
    gpu_ms_diar: z.number().default(0),
    buffer_s: z.number(),
    // A video run reads its file, then waits its turn for the one whole-file speaker pass, then is in it.
    // Absent means reading: a live session, or a speech image from before video runs.
    phase: z.enum(["reading", "waiting", "diarizing"]).optional(),
    duration_s: z.number().nullish(),
  }),
  z.object({ type: z.literal("diar.turns"), window: DiarWindow, turns: z.array(Turn), matches: z.array(Match), gpu_ms: z.number() }),
  z.object({ type: z.literal("speaker.new"), speaker_id: z.string(), first_seen_t: z.number() }),
  z.object({ type: z.literal("speaker.merged"), speaker_id: z.string(), into: z.string(), score: z.number() }),
  // Every current speaker's voiceprint, after each merge pass; n is how many windows it averages.
  z.object({ type: z.literal("speaker.voices"), voices: z.array(Voice) }),
  // A caption crop the speech service saw change; ocr_text is its local OCR, empty when the strip holds no text.
  // frame_b64 is the whole picture the crop was cut from, when the read kept it.
  z.object({ type: z.literal("caption.frame"), t: z.number(), ocr_text: z.string(), jpeg_b64: z.string(), frame_b64: z.string().nullish() }),
  // A video run's whole picture whose text changed, for the people a title slide or speaker card prints.
  z.object({ type: z.literal("card.frame"), t: z.number(), ocr_text: z.string(), frame_b64: z.string() }),
  z.object({ type: z.literal("session.ended"), reason: z.enum(["stopped", "source_ended", "error"]), message: z.string().default("") }),
]);
export type SpeechEvent = z.infer<typeof SpeechEvent>;
export type DiarTurnsEvent = Extract<SpeechEvent, { type: "diar.turns" }>;
export type SpeakerNewEvent = Extract<SpeechEvent, { type: "speaker.new" }>;
export type SpeakerMergedEvent = Extract<SpeechEvent, { type: "speaker.merged" }>;
export type CaptionFrameEvent = Extract<SpeechEvent, { type: "caption.frame" }>;
export type CardFrameEvent = Extract<SpeechEvent, { type: "card.frame" }>;

export const StartMessage = z.object({
  session_id: z.string(),
  url: z.string().optional(),
  file: z.string().optional(),
  replay_of: z.string().optional(),
  speed: z.number().optional(),
  config: SessionConfig,
});
export type StartMessage = z.infer<typeof StartMessage>;

export const SessionStatus = z.enum(["starting", "live", "degraded", "stopped"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const Session = z.object({
  id: z.string(),
  source_url: z.string().nullable(),
  source_file: z.string().nullable(),
  replay_of: z.string().nullable(),
  source_id: z.string().nullable(),
  priority: z.number().nullable(),
  video_id: z.string().nullable(),
  status: SessionStatus,
  started_at: z.string().nullable(),
  stopped_at: z.string().nullable(),
  config: SessionConfig,
  models: z.record(z.string(), z.string()),
  error: z.string().nullable(),
  created_at: z.string(),
  kind: SessionKind.default("live"),
  media: Media.nullable().default(null),
  // A video run whose whole-file speaker pass landed.
  complete: z.boolean().default(false),
  error_kind: ErrorKind.nullable().default(null),
});
export type Session = z.infer<typeof Session>;

export const Segment = z.object({
  id: z.number(),
  session_id: z.string(),
  t0: z.number(),
  t1: z.number(),
  text: z.string(),
  words: z.array(Word),
});
export type Segment = z.infer<typeof Segment>;

export const Health = z.object({
  t: z.number(),
  lag_s: z.number(),
  gpu_ms_asr: z.number(),
  gpu_ms_diar: z.number(),
  buffer_s: z.number(),
  received_at: z.string(),
});
export type Health = z.infer<typeof Health>;

export const Speaker = z.object({
  speaker_id: z.string(),
  first_seen_t: z.number(),
  last_seen_t: z.number(),
  talk_s: z.number(),
  merged_into: z.string().nullable(),
  name: z.string().nullable(),
  role: z.string().nullable(),
  name_confidence: z.number().nullable(),
  name_quote: z.string().nullable(),
  name_call_id: z.number().nullable(),
  name_source: z.enum(["transcript", "caption", "voiceprint", "description", "thumbnail"]).nullable(),
  name_frame_id: z.number().nullable(),
  promo: z.boolean(),
});
export type Speaker = z.infer<typeof Speaker>;

export const WindowRecord = z.object({ id: z.number(), t0: z.number(), t1: z.number(), gpu_ms: z.number(), matches: z.array(Match) });
export type WindowRecord = z.infer<typeof WindowRecord>;

export const ProposalStatus = z.enum(["accepted", "rejected"]);
export type ProposalStatus = z.infer<typeof ProposalStatus>;

// One name the model proposed for a speaker, and what the judge made of it (backend/src/pipeline/naming.ts).
export const NameProposal = z.object({
  id: z.number(),
  session_id: z.string(),
  call_id: z.number(),
  speaker_id: z.string(),
  name: z.string(),
  role: z.string().nullable(),
  confidence: z.number(),
  quote: z.string(),
  quote_verified: z.boolean(),
  status: ProposalStatus,
  reason: z.string().nullable(),
  created_at: z.string(),
});
export type NameProposal = z.infer<typeof NameProposal>;

export const CaptionKind = z.enum(["person", "headline", "promo", "other", "none"]);
export type CaptionKind = z.infer<typeof CaptionKind>;

// One judged caption span: a name read on screen, the speech seconds of each speaker under it, and the verdict.
export const CaptionSpan = z.object({
  id: z.number(),
  session_id: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  text: z.string(),
  t0: z.number(),
  t1: z.number(),
  first_frame_id: z.number(),
  shares: z.record(z.string(), z.number()),
  speaker_id: z.string().nullable(),
  status: ProposalStatus,
  reason: z.string().nullable(),
  created_at: z.string(),
});
export type CaptionSpan = z.infer<typeof CaptionSpan>;

export const SpeakerDetail = z.object({
  speaker: Speaker,
  windows: z.array(WindowRecord),
  proposals: z.array(NameProposal),
  caption_spans: z.array(CaptionSpan),
});
export type SpeakerDetail = z.infer<typeof SpeakerDetail>;

export const TurnsUpdate = z.object({ window: DiarWindow, turns: z.array(Turn) });
export type TurnsUpdate = z.infer<typeof TurnsUpdate>;

export const Polarity = z.enum(["bullish", "bearish", "neutral", "none"]);
export type Polarity = z.infer<typeof Polarity>;

export const ClaimStatus = z.enum(["ok", "unverified", "duplicate"]);
export type ClaimStatus = z.infer<typeof ClaimStatus>;

export const Claim = z.object({
  id: z.number(),
  session_id: z.string(),
  call_id: z.number(),
  speaker_id: z.string().nullable(),
  t0: z.number().nullable(),
  t1: z.number().nullable(),
  claim: z.string(),
  topics: z.array(z.string()),
  polarity: Polarity,
  quote: z.string(),
  quote_verified: z.boolean(),
  status: ClaimStatus,
  created_at: z.string(),
});
export type Claim = z.infer<typeof Claim>;

// What the feed and the SSE ring carry about a call; the texts stay behind GET /calls/:id.
export const CallSummary = z.object({
  id: z.number(),
  session_id: z.string(),
  step: z.string(),
  prompt_version: z.string(),
  model: z.string(),
  window_t0: z.number(),
  window_t1: z.number(),
  attempt: z.number(),
  input_tokens: z.number().nullable(),
  output_tokens: z.number().nullable(),
  cost_usd: z.number().nullable(),
  latency_ms: z.number(),
  error: z.string().nullable(),
  claim_count: z.number(),
  created_at: z.string(),
});
export type CallSummary = z.infer<typeof CallSummary>;

export const LlmCall = CallSummary.extend({ input: z.string(), output: z.string().nullable(), parsed: z.unknown() });
export type LlmCall = z.infer<typeof LlmCall>;

export const CallDetail = z.object({ call: LlmCall, claims: z.array(Claim), proposals: z.array(NameProposal) });
export type CallDetail = z.infer<typeof CallDetail>;

// Extraction settings, read out of session.config so a replay can change them without a deploy. Unknown keys are ignored.
export const ExtractConfig = z.object({
  extract: z.boolean().default(true),
  extract_interval_s: z.number().min(1).default(30), // on stream time every boundary a segment passes queues a run; below a second that is a flood of them
  context_tail_s: z.number().nonnegative().default(60),
  extract_max_s: z.number().positive().default(120),
  dedupe_n: z.number().int().nonnegative().default(20),
  extract_model: z.string().min(1).default("sonnet"),
  extract_prompt: z.string().regex(/^v\d+$/).default("v2"),
});
export type ExtractConfig = z.infer<typeof ExtractConfig>;

// Naming settings, read out of session.config like ExtractConfig. Unknown keys are ignored.
export const NameConfig = z.object({
  name: z.boolean().default(true),
  name_interval_s: z.number().min(5).default(60), // each tick is a model call when anyone is unnamed; faster than this buys nothing
  name_window_s: z.number().positive().default(180),
  name_floor: z.number().min(0).max(1).default(0.7),
  // Measured on the claude -p rail: haiku thought for 40 to 105 s a call and named on weaker evidence; sonnet took 5 to 10 s.
  name_model: z.string().min(1).default("sonnet"),
  name_prompt: z.string().regex(/^v\d+$/).default("v1"),
});
export type NameConfig = z.infer<typeof NameConfig>;

// Naming a recording, read out of session.config like NameConfig. One call at the end of a video run, over the whole
// transcript with the video's title, description and chapters. Unknown keys are ignored.
export const VideoNameConfig = z.object({
  video_name: z.boolean().default(true),
  video_name_model: z.string().min(1).default("sonnet"),
  video_name_prompt: z.string().regex(/^v\d+$/).default("v2"),
  // The thumbnail's people: one vision call per run, before the naming call. Off, the run is named as before.
  thumbnail: z.boolean().default(true),
  thumbnail_model: z.string().min(1).default("sonnet"),
  thumbnail_prompt: z.string().regex(/^v\d+$/).default("v1"),
  // Cards in the video itself: a title slide or speaker card the box saw (card.frame), read like the thumbnail, at most
  // card_max_reads vision calls a run. Their people join the thumbnail's; a picture printing more than card_max_people
  // is a programme or an agenda, not the people on stage, and is left out.
  cards: z.boolean().default(true),
  card_model: z.string().min(1).default("sonnet"),
  card_prompt: z.string().regex(/^v\d+$/).default("v1"),
  card_max_reads: z.number().int().nonnegative().default(8),
  card_max_people: z.number().int().positive().default(6),
  // A card printing one person shown while nobody talks names the voice holding card_share of the first card_talk_s
  // seconds of talk from the card on.
  card_talk_s: z.number().positive().default(60),
  card_share: z.number().min(0.5).max(1).default(0.7),
  // The most the call's input may be. A transcript past it is cut to where people are introduced.
  video_name_max_chars: z.number().int().min(2000).default(120_000),
  video_name_floor: z.number().min(0).max(1).default(0.7),
});
export type VideoNameConfig = z.infer<typeof VideoNameConfig>;

// Turn settling, read out of session.config like NameConfig. Unknown keys are ignored.
export const SettleConfig = z.object({
  // Speaker labels keep changing this long after a turn ends: diarization re-reads the last 60 s every 10 s, so after
  // about 70 s a word's speaker is final. Merges (every 120 s) can still come later; Fiber applies those through
  // stream_speakers.merged_into, so they need not hold a turn back.
  settle_s: z.number().nonnegative().default(90),
  settle_interval_s: z.number().min(1).default(15),
});
export type SettleConfig = z.infer<typeof SettleConfig>;

// Caption naming settings, read out of session.config like NameConfig. Unknown keys are ignored.
export const CaptionConfig = z.object({
  captions: z.boolean().default(true),
  caption_share: z.number().min(0.5).max(1).default(0.7), // below half, two speakers could both "dominate" a span
  caption_min_speech_s: z.number().nonnegative().default(3),
  // A span ends this long after its last reading at most: name captions were measured at one to five seconds on screen,
  // and a headline that stays up can keep the next crop from being sent long after the name has gone.
  caption_max_hold_s: z.number().positive().default(8),
  // Measured 2026-12-07 on a crop with a name caption beside a "HUSAIN:" headline: sonnet read the person (6.4 s), haiku called it other (6.8 s).
  caption_model: z.string().min(1).default("sonnet"),
  caption_prompt: z.string().regex(/^v\d+$/).default("v1"),
  // A crop whose OCR text has fewer letters than this outside its numbers is not read: a ticker, a clock, a logo.
  // Measured 2026-12-13 on 16,743 read crops: 3,338 fell under 8 and none of them was a person caption (the shortest had 9).
  caption_min_letters: z.number().int().nonnegative().default(8),
  // Text read as not a person caption this many times is not read again in the session; see createCaptionMemo. 0 reads every crop.
  caption_reuse_after: z.number().int().nonnegative().default(4),
});
export type CaptionConfig = z.infer<typeof CaptionConfig>;

export const TopicCount = z.object({ topic: z.string(), count: z.number() });
export type TopicCount = z.infer<typeof TopicCount>;

export const Topics = z.object({ from: z.number(), to: z.number(), topics: z.array(TopicCount) });
export type Topics = z.infer<typeof Topics>;

// GET /claims: every claim across sessions, filtered, with facets counted over the same filtered set.
export const Lean = z.object({ bullish: z.number(), bearish: z.number(), neutral: z.number(), none: z.number() });
export type Lean = z.infer<typeof Lean>;

// A claim with its speaker resolved through merges: id is the survivor, name and role are the survivor's.
export const ClaimHit = Claim.extend({ speaker: z.object({ id: z.string().nullable(), name: z.string().nullable(), role: z.string().nullable() }) });
export type ClaimHit = z.infer<typeof ClaimHit>;

export const ShowFacet = z.object({
  session_id: z.string(),
  video_id: z.string().nullable(),
  source_file: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  count: z.number(),
});
export type ShowFacet = z.infer<typeof ShowFacet>;

export const TopicFacet = z.object({ value: z.string(), count: z.number(), lean: Lean, voices: z.array(z.string()) });
export type TopicFacet = z.infer<typeof TopicFacet>;

export const SpeakerFacet = z.object({ name: z.string().nullable(), count: z.number(), lean: Lean, topics: z.array(z.string()) });
export type SpeakerFacet = z.infer<typeof SpeakerFacet>;

export const ClaimSearch = z.object({
  total: z.number(),
  as_of: z.number().nullable(),
  offset: z.number(),
  next_offset: z.number().nullable(),
  items: z.array(ClaimHit),
  lean: Lean,
  shows: z.array(ShowFacet),
  topics: z.array(TopicFacet),
  speakers: z.array(SpeakerFacet),
  session_speakers: z.record(z.string(), z.array(Speaker)),
});
export type ClaimSearch = z.infer<typeof ClaimSearch>;

// The query string of GET /claims, after repeated keys are gathered into arrays by the route.
export const ClaimSearchQuery = z.object({
  q: z.string().trim().max(200).optional().transform((v) => v || undefined),
  topic: z.array(z.string().trim().min(1)).default([]),
  speaker: z.array(z.string().min(1)).default([]),
  polarity: z.array(Polarity).default([]),
  session: z.array(z.uuid()).default([]),
  all: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  as_of: z.coerce.number().int().positive().optional(),
});
export type ClaimSearchQuery = z.output<typeof ClaimSearchQuery>;

export const CreateSessionBody = z
  .object({
    url: z.url().optional(),
    file: z.string().min(1).optional(),
    speed: z.number().nonnegative().optional(),
    config: SessionConfig.optional(),
    // Ties the session to one of Fiber's sources, so it is pushed there and counts against the box's slots.
    source_id: z.string().min(1).optional(),
    // 'video': a recording run as Fiber's plan runs one (one speaker pass over the whole file, named once at the end),
    // for a caller other than Fiber, such as yt-list. Never on a source: those come from the plan.
    kind: SessionKind.optional(),
  })
  .refine((body) => (body.url === undefined) !== (body.file === undefined), { message: "exactly one of url or file" });
export type CreateSessionBody = z.infer<typeof CreateSessionBody>;

// A null config value removes the key from the original's config, so the replay falls back to the default.
export const ReplayBody = z.object({ config: SessionConfig.optional(), speed: z.number().nonnegative().optional() });
export type ReplayBody = z.infer<typeof ReplayBody>;

export const Snapshot = z.object({
  session: Session,
  segments: z.array(Segment),
  health: Health.nullable(),
  speakers: z.array(Speaker),
  claims: z.array(Claim),
  calls: z.array(CallSummary),
  cost_usd: z.number(),
  seq: z.number(),
});
export type Snapshot = z.infer<typeof Snapshot>;

export const LiveEvent = z.discriminatedUnion("type", [
  z.object({ seq: z.number(), type: z.literal("snapshot"), data: Snapshot }),
  z.object({ seq: z.number(), type: z.literal("segment"), data: Segment }),
  z.object({ seq: z.number(), type: z.literal("health"), data: Health }),
  z.object({ seq: z.number(), type: z.literal("session"), data: Session }),
  z.object({ seq: z.number(), type: z.literal("segment.updated"), data: Segment }),
  // A video run's one speaker pass re-labels every segment at once: one event with the count, and the page refetches.
  z.object({ seq: z.number(), type: z.literal("segments.updated"), data: z.object({ count: z.number() }) }),
  z.object({ seq: z.number(), type: z.literal("turns"), data: TurnsUpdate }),
  z.object({ seq: z.number(), type: z.literal("speaker"), data: Speaker }),
  z.object({ seq: z.number(), type: z.literal("call"), data: CallSummary }),
  z.object({ seq: z.number(), type: z.literal("claims.new"), data: z.array(Claim) }),
]);
export type LiveEvent = z.infer<typeof LiveEvent>;
