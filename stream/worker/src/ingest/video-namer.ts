import type { LlmClient } from "../agents/llm-client";
import { runVideoNaming } from "../agents/name-video";
import { loadPrompt } from "../agents/prompts/registry";
import { type Media, VideoNameConfig } from "../contracts";
import type { Queryable } from "../db";
import { childLogger } from "../lib/logger";
import { segmentsToLines } from "../pipeline/lines";
import { fixed } from "../pipeline/naming";
import { resolveLines } from "../pipeline/video-naming";
import type { Hub } from "../realtime/hub";
import * as segments from "../repositories/segments";
import * as sessions from "../repositories/sessions";
import * as speakers from "../repositories/speakers";
import { createLoop, type Loop, type LoopFactory } from "./loop";

const log = childLogger({ module: "video-namer" });

// A four-hour recording is a few thousand segments; this is far above any.
const ALL_SEGMENTS = 100_000;
const NO_MEDIA: Media = { title: null, channel: null, channel_id: null, description: null, chapters: [], tags: [], published_at: null, duration_s: null };

export interface VideoNamerDeps {
  db: Queryable;
  hub: Hub;
  sessionId: string;
  llm: LlmClient;
  config: VideoNameConfig;
}

/**
 * One per video run. Nothing happens while the recording is read: its speakers exist only after the whole-file pass.
 * The final run, after the captions are judged and before the turns settle, asks the model once who the unnamed
 * speakers are, with the whole transcript and what the publisher wrote about the video. A run that ended without its
 * speaker pass is not named.
 */
export function createVideoNamer(deps: VideoNamerDeps): Loop {
  const { db, hub, sessionId, llm, config } = deps;
  const prompt = { ...loadPrompt("name-video", config.video_name_prompt), model: config.video_name_model };

  async function run(upTo: number): Promise<void> {
    if (upTo !== Number.POSITIVE_INFINITY) return;
    try {
      const session = await sessions.get(db, sessionId);
      if (!session?.complete) return;
      const roster = await speakers.list(db, sessionId);
      const lines = resolveLines(segmentsToLines(await segments.list(db, sessionId, { limit: ALL_SEGMENTS })), roster);
      const rows = new Map(roster.map((s) => [s.speaker_id, s]));
      const present = [...new Set(lines.flatMap((l) => (l.speaker_id === null ? [] : [l.speaker_id])))];
      // A caption or a known voice already named them, more surely than this pass can.
      const unnamed = present.filter((id) => {
        const row = rows.get(id);
        return !row || (!fixed(row) && row.name === null);
      });
      if (unnamed.length === 0) return;
      const result = await runVideoNaming(
        { db, llm, sessionId, prompt, floor: config.video_name_floor, maxChars: config.video_name_max_chars },
        { media: session.media ?? NO_MEDIA, roster, lines },
      );
      hub.publish(sessionId, { type: "call", data: result.call });
      for (const speaker of result.named) hub.publish(sessionId, { type: "speaker", data: speaker });
    } catch (error) {
      // The transcript is worth having without names: the session goes on to settle.
      log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "video naming failed");
    }
  }

  // Never on an interval: the one run is the final one.
  return createLoop(run, { intervalS: Number.POSITIVE_INFINITY, finalRun: true });
}

/** Only a video run names this way; null for a live session, or when the run's config turns it off. Throws on a bad config or an unknown prompt version. */
export function videoNamerFactory(llm: LlmClient): LoopFactory {
  return ({ db, hub, sessionId, config, kind }) => {
    if (kind !== "video") return null;
    const parsed = VideoNameConfig.parse(config);
    if (!parsed.video_name) return null;
    return createVideoNamer({ db, hub, sessionId, llm, config: parsed });
  };
}
