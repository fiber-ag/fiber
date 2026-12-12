import type { Voice } from "../contracts";
import type { Queryable } from "../db";
import { childLogger } from "../lib/logger";
import type { KnownVoice } from "../push/fiber-client";
import type { Hub } from "../realtime/hub";
import * as speakers from "../repositories/speakers";

const log = childLogger({ module: "voice-matcher" });

// The same rule Fiber's own matcher uses: a clear best, well ahead of the next person.
const MATCH = 0.75;
const MARGIN = 0.05;
// Windows a voiceprint must average before it is compared: fewer are too noisy to name anyone.
const MIN_N = 3;
// After a failed load the known voices are not asked for again for this long.
const RETRY_MS = 5 * 60_000;

function cosine(a: number[], b: number[]): number {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

/** The known person this voice clearly is, or null. A voiceprint of another length came from another voice model. */
export function bestMatch(embedding: number[], known: KnownVoice[]): { name: string; role: string | null; similarity: number } | null {
  const byName = new Map<string, { voice: KnownVoice; similarity: number }>();
  for (const voice of known) {
    if (voice.embedding.length !== embedding.length) continue;
    const similarity = cosine(embedding, voice.embedding);
    const key = voice.name.toLowerCase();
    if (similarity > (byName.get(key)?.similarity ?? -1)) byName.set(key, { voice, similarity });
  }
  const [top, next] = [...byName.values()].sort((a, b) => b.similarity - a.similarity);
  if (!top || top.similarity < MATCH || top.similarity - (next?.similarity ?? 0) < MARGIN) return null;
  return { name: top.voice.name, role: top.voice.role, similarity: Math.round(top.similarity * 1000) / 1000 };
}

export interface VoiceMatcher {
  /** Compares each voiceprint that changed with the known voices and names the speakers that match. */
  onVoices(voices: Voice[]): Promise<void>;
}

export type VoiceMatcherFactory = (ctx: { db: Queryable; hub: Hub; sessionId: string }) => VoiceMatcher | null;

/**
 * One per session. A voice is compared with the people Fiber has named before as soon as it has been heard over a few
 * windows, so a returning host is named within seconds.
 */
export function createVoiceMatcher(deps: { db: Queryable; hub: Hub; sessionId: string; load: () => Promise<KnownVoice[]>; now?: () => number }): VoiceMatcher {
  const { db, hub, sessionId } = deps;
  const now = deps.now ?? Date.now;
  let known: KnownVoice[] | null = null;
  let retryAt = 0;
  return {
    async onVoices(voices) {
      if (known === null) {
        if (now() < retryAt) return;
        try {
          known = await deps.load();
        } catch (error) {
          retryAt = now() + RETRY_MS;
          log.warn({ sessionId, err: error instanceof Error ? error.message : String(error) }, "known voices not loaded");
          return;
        }
      }
      for (const voice of voices) {
        if (voice.n < MIN_N) continue;
        const person = bestMatch(voice.embedding, known);
        if (!person) continue;
        const named = await speakers.setVoiceName(db, sessionId, voice.speaker_id, person);
        if (named) hub.publish(sessionId, { type: "speaker", data: named });
      }
    },
  };
}
