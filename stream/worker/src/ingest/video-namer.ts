import type { LlmClient } from "../agents/llm-client";
import { runVideoNaming } from "../agents/name-video";
import { fetchThumbnail, readThumbnail } from "../agents/thumbnail";
import { loadPrompt } from "../agents/prompts/registry";
import { type Media, type ThumbnailPerson, VideoNameConfig } from "../contracts";
import type { Queryable } from "../db";
import { childLogger } from "../lib/logger";
import { segmentsToLines } from "../pipeline/lines";
import { fixed } from "../pipeline/naming";
import { resolveLines, thumbnailNames } from "../pipeline/video-naming";
import type { Hub } from "../realtime/hub";
import * as segments from "../repositories/segments";
import * as sessions from "../repositories/sessions";
import * as speakers from "../repositories/speakers";
import * as thumbnails from "../repositories/thumbnails";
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
  /** How the thumbnail is downloaded; tests hand in their own. */
  fetch?: typeof fetch;
}

/**
 * One per video run. Nothing happens while the recording is read: its speakers exist only after the whole-file pass.
 * The final run, after the captions are judged and before the turns settle, reads the video's thumbnail once (the
 * people it prints, for a conference upload), asks the model once who the unnamed speakers are, with the whole
 * transcript, what the publisher wrote about the video and the thumbnail's people, then lets code apply what the
 * thumbnail settles (its spelling and roles, and the last voice left). A run that ended without its speaker pass is
 * not named.
 */
export function createVideoNamer(deps: VideoNamerDeps): Loop {
  const { db, hub, sessionId, llm, config } = deps;
  const prompt = { ...loadPrompt("name-video", config.video_name_prompt), model: config.video_name_model };
  const thumbPrompt = { ...loadPrompt("thumbnail", config.thumbnail_prompt), model: config.thumbnail_model };

  /** The people the thumbnail prints, read once per session; a run read before is not read again. */
  async function thumbnailPeople(videoId: string | null, title: string | null): Promise<ThumbnailPerson[]> {
    if (!config.thumbnail || !videoId) return [];
    const stored = await thumbnails.get(db, sessionId);
    if (stored) return stored.people;
    const image = await fetchThumbnail(videoId, deps.fetch);
    if (!image) {
      await thumbnails.save(db, sessionId, { image: null, people: [], callId: null });
      return [];
    }
    const read = await readThumbnail({ db, llm, sessionId, prompt: thumbPrompt }, { jpegB64: image.toString("base64"), title });
    hub.publish(sessionId, { type: "call", data: read.call });
    await thumbnails.save(db, sessionId, { image, people: read.people, callId: read.callId });
    return read.people;
  }

  async function run(upTo: number): Promise<void> {
    if (upTo !== Number.POSITIVE_INFINITY) return;
    try {
      const session = await sessions.get(db, sessionId);
      if (!session?.complete) return;
      const media = session.media ?? NO_MEDIA;
      const thumbnail = await thumbnailPeople(session.video_id, media.title).catch((error: unknown) => {
        log.error({ sessionId, err: error instanceof Error ? error.message : String(error) }, "thumbnail read failed");
        return [];
      });
      const roster = await speakers.list(db, sessionId);
      const lines = resolveLines(segmentsToLines(await segments.list(db, sessionId, { limit: ALL_SEGMENTS })), roster);
      const rows = new Map(roster.map((s) => [s.speaker_id, s]));
      const present = [...new Set(lines.flatMap((l) => (l.speaker_id === null ? [] : [l.speaker_id])))];
      // A caption or a known voice already named them, more surely than this pass can.
      const unnamed = present.filter((id) => {
        const row = rows.get(id);
        return !row || (!fixed(row) && row.name === null);
      });
      if (unnamed.length > 0) {
        const result = await runVideoNaming(
          { db, llm, sessionId, prompt, floor: config.video_name_floor, maxChars: config.video_name_max_chars },
          { media, roster, lines, thumbnail },
        );
        hub.publish(sessionId, { type: "call", data: result.call });
        for (const speaker of result.named) hub.publish(sessionId, { type: "speaker", data: speaker });
      }
      for (const n of thumbnailNames(await speakers.list(db, sessionId), lines, thumbnail)) {
        const speaker = await speakers.setThumbnailName(db, sessionId, n.speakerId, n);
        if (speaker) hub.publish(sessionId, { type: "speaker", data: speaker });
      }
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
