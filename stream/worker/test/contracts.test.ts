import { expect, test } from "vitest";

import { CallSummary, Claim, CreateSessionBody, ExtractConfig, LiveEvent, NameConfig, NameProposal, SettleConfig, Snapshot, SpeechEvent } from "../src/contracts";

test("a session that sets nothing settles a turn 90 s after it ends, checked every 15 s", () => {
  expect(SettleConfig.parse({})).toMatchObject({ settle_s: 90, settle_interval_s: 15 });
  expect(SettleConfig.parse({ settle_s: 180 }).settle_s).toBe(180);
});

test("SpeechEvent parses what speech sends and rejects the rest", () => {
  const segment = SpeechEvent.parse({ type: "asr.segment", t0: 1, t1: 2, text: "hi", words: [{ w: "hi", t0: 1, t1: 2, p: 0.9 }] });
  expect(segment.type).toBe("asr.segment");
  const ended = SpeechEvent.parse({ type: "session.ended", reason: "error" });
  expect(ended.type === "session.ended" && ended.message).toBe("");
  expect(SpeechEvent.safeParse({ type: "diar.turns" }).success).toBe(false);
});

test("CreateSessionBody needs exactly one of url or file", () => {
  expect(CreateSessionBody.safeParse({ url: "https://youtube.com/watch?v=QB5BNdBFujE" }).success).toBe(true);
  expect(CreateSessionBody.safeParse({ file: "/data/x.wav", speed: 0 }).success).toBe(true);
  expect(CreateSessionBody.safeParse({}).success).toBe(false);
  expect(CreateSessionBody.safeParse({ url: "https://a.b", file: "x" }).success).toBe(false);
  expect(CreateSessionBody.safeParse({ url: "nope" }).success).toBe(false);
});

test("LiveEvent discriminates on type", () => {
  const parsed = LiveEvent.parse({
    seq: 3,
    type: "health",
    data: { t: 1, lag_s: 2, gpu_ms_asr: 3, gpu_ms_diar: 0, buffer_s: 4, received_at: "2026-09-23T00:00:00.000Z" },
  });
  expect(parsed.type).toBe("health");
  expect(LiveEvent.safeParse({ seq: 1, type: "segment", data: {} }).success).toBe(false);
});

test("speech speaker events parse, and health without gpu_ms_diar defaults to 0", () => {
  const turns = SpeechEvent.parse({
    type: "diar.turns",
    window: { t0: 0, t1: 60 },
    turns: [{ t0: 1, t1: 4.2, speaker_id: "S1" }],
    matches: [{ local: "SPEAKER_00", speech_s: 24.9, speaker_id: "S1", scores: { S1: 0.98 }, new: false }],
    gpu_ms: 1612.3,
  });
  expect(turns.type).toBe("diar.turns");
  expect(SpeechEvent.parse({ type: "speaker.new", speaker_id: "S3", first_seen_t: 31.2 }).type).toBe("speaker.new");
  expect(SpeechEvent.parse({ type: "speaker.merged", speaker_id: "S5", into: "S2", score: 0.81 }).type).toBe("speaker.merged");
  const health = SpeechEvent.parse({ type: "health", t: 1, lag_s: 0, gpu_ms_asr: 1, buffer_s: 0 });
  expect(health.type === "health" && health.gpu_ms_diar).toBe(0);
});

test("ExtractConfig fills every default from an empty session config and rejects bad values", () => {
  expect(ExtractConfig.parse({})).toEqual({
    extract: true, extract_interval_s: 30, context_tail_s: 60, extract_max_s: 120, dedupe_n: 20, extract_model: "sonnet", extract_prompt: "v2",
  });
  expect(ExtractConfig.parse({ speed: 2, extract_model: "haiku" }).extract_model).toBe("haiku");
  expect(ExtractConfig.safeParse({ extract_interval_s: 0 }).success).toBe(false);
  expect(ExtractConfig.safeParse({ extract_interval_s: 0.5 }).success).toBe(false);
  expect(ExtractConfig.safeParse({ extract_prompt: "latest" }).success).toBe(false);
});

test("claim and call events parse and the snapshot carries both lists", () => {
  const claim = {
    id: 1, session_id: "s", call_id: 7, speaker_id: null, t0: null, t1: null, claim: "x", topics: ["fed"],
    polarity: "none", quote: "x", quote_verified: false, status: "unverified", created_at: "2026-09-28T00:00:00.000Z",
  };
  expect(Claim.parse(claim).status).toBe("unverified");
  expect(Claim.safeParse({ ...claim, polarity: "up" }).success).toBe(false);
  const call = {
    id: 7, session_id: "s", step: "extract", prompt_version: "v1", model: "sonnet", window_t0: 0, window_t1: 30, attempt: 1,
    input_tokens: 10, output_tokens: 5, cost_usd: 0.001, latency_ms: 800, error: null, claim_count: 1, created_at: "2026-09-28T00:00:00.000Z",
  };
  expect(CallSummary.parse(call).claim_count).toBe(1);
  expect(LiveEvent.parse({ seq: 1, type: "claims.new", data: [claim] }).type).toBe("claims.new");
  expect(LiveEvent.parse({ seq: 2, type: "call", data: call }).type).toBe("call");
  expect(Snapshot.safeParse({ session: {}, segments: [], health: null, speakers: [], seq: 0 }).success).toBe(false);
});

test("NameConfig fills every default from an empty session config and rejects bad values", () => {
  expect(NameConfig.parse({})).toEqual({ name: true, name_interval_s: 60, name_window_s: 180, name_floor: 0.7, name_model: "sonnet", name_prompt: "v1" });
  expect(NameConfig.safeParse({ name_floor: 1.5 }).success).toBe(false);
  expect(NameConfig.safeParse({ name_interval_s: 1 }).success).toBe(false);
  expect(NameConfig.safeParse({ name_prompt: "latest" }).success).toBe(false);
});

test("a proposal parses, and the snapshot needs the session cost", () => {
  const proposal = {
    id: 1, session_id: "s", call_id: 2, speaker_id: "S3", name: "Cathie Wood", role: null, confidence: 0.9,
    quote: "joining us is Cathie Wood", quote_verified: true, status: "accepted", reason: null, created_at: "2026-09-29T00:00:00.000Z",
  };
  expect(NameProposal.parse(proposal)).toEqual(proposal);
  expect(NameProposal.safeParse({ ...proposal, status: "maybe" }).success).toBe(false);
  const session = {
    id: "s", source_url: null, source_file: "x.wav", source_id: null, priority: null, replay_of: null, video_id: null, status: "live", started_at: null, stopped_at: null,
    config: {}, models: {}, error: null, created_at: "2026-09-29T00:00:00.000Z",
  };
  const snapshot = { session, segments: [], health: null, speakers: [], claims: [], calls: [], seq: 0 };
  expect(Snapshot.safeParse(snapshot).success).toBe(false);
  expect(Snapshot.parse({ ...snapshot, cost_usd: 0.25 }).cost_usd).toBe(0.25);
});


test("a session.started with the video's media parses, and one without still does", () => {
  const base = { type: "session.started", session_id: "s", started_at: "2026-12-12T00:00:00Z", source: {}, models: {}, config: {} };
  const media = { title: "Fed chair interview", channel: "Bloomberg Television", channel_id: "UCx", description: "00:10 - Jay Powell, Fed", chapters: [{ t0: 10, title: "Jay Powell, Fed" }], tags: ["fed"], published_at: "2026-11-20T15:00:00+00:00", duration_s: 1800 };
  const withMedia = SpeechEvent.parse({ ...base, media });
  expect(withMedia.type === "session.started" && withMedia.media).toEqual(media);
  const plain = SpeechEvent.parse(base);
  expect(plain.type === "session.started" && plain.media).toBeUndefined();
  // A probe that learned nothing still gives the lists.
  const bare = SpeechEvent.parse({ ...base, media: {} });
  expect(bare.type === "session.started" && bare.media).toEqual({ title: null, channel: null, channel_id: null, description: null, chapters: [], tags: [], published_at: null, duration_s: null });
});

test("health says which phase a video run is in; a live session's health says none", () => {
  const base = { type: "health", t: 1, lag_s: 0, gpu_ms_asr: 0, buffer_s: 0 };
  const live = SpeechEvent.parse(base);
  expect(live.type === "health" && [live.phase, live.duration_s]).toEqual([undefined, undefined]);
  const waiting = SpeechEvent.parse({ ...base, phase: "waiting", duration_s: 1800 });
  expect(waiting.type === "health" && [waiting.phase, waiting.duration_s]).toEqual(["waiting", 1800]);
  expect(SpeechEvent.safeParse({ ...base, phase: "napping" }).success).toBe(false);
});
