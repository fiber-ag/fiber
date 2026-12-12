import type { Queryable } from "../db";
import { isAired, isPromoVoice, runHashes, wordCount } from "../pipeline/promos";
import type { Turn } from "../pipeline/turns";
import type { Hub } from "../realtime/hub";
import * as promos from "../repositories/promos";
import * as speakers from "../repositories/speakers";

/**
 * Reads newly settled turns for repeats. A turn made mostly of word runs aired before on this source counts as aired,
 * and a voice is a promo voice for as long as most of its words are aired ones: a host who reads a promo and then
 * speaks live stops being one. A host's own voice in a promo for their show is a promo voice too, which is why promo
 * voices are told by their words and never remembered by voiceprint.
 */
export async function hearTurns(deps: { db: Queryable; hub?: Hub; sessionId: string; source: string; now?: () => Date }, turns: Turn[]): Promise<void> {
  const { db, hub, sessionId, source } = deps;
  const at = (deps.now ?? (() => new Date()))();
  const tally = new Map<string, { judged: number; aired: number }>();
  for (const turn of turns) {
    const hashes = runHashes(turn.text);
    if (hashes.length === 0) continue;
    const aired = isAired(hashes, await promos.airedBefore(db, source, hashes));
    await promos.record(db, source, hashes, at);
    if (turn.speaker_id === null) continue;
    const n = wordCount(turn.text);
    const t = tally.get(turn.speaker_id) ?? { judged: 0, aired: 0 };
    tally.set(turn.speaker_id, { judged: t.judged + n, aired: t.aired + (aired ? n : 0) });
  }
  for (const [speakerId, t] of tally) {
    const total = await speakers.countWords(db, sessionId, speakerId, t.judged, t.aired);
    if (!total) continue;
    const changed = await speakers.setPromo(db, sessionId, speakerId, isPromoVoice(total.aired, total.judged));
    if (changed) hub?.publish(sessionId, { type: "speaker", data: changed });
  }
}
