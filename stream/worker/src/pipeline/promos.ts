import { createHash } from "node:crypto";

// A run is this many words in a row. Eight is long enough that live speech almost never repeats one by chance.
const RUN_WORDS = 8;
// A turn with fewer runs than this is too short to judge, and counts neither way.
const MIN_RUNS = 4;
// A run counts as aired once it has been heard in this many earlier airings.
export const AIRED_AFTER = 2;
// A turn is aired when this share of its runs is; a voice is a promo voice when this share of its judged words is.
const SHARE = 0.6;
const MIN_AIRED_WORDS = 30;

const words = (text: string): string[] => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter(Boolean);

export const wordCount = (text: string): number => words(text).length;

/** The hash of every run of words in a turn, as bigint strings; empty when the turn is too short to judge. */
export function runHashes(text: string): string[] {
  const w = words(text);
  const hashes = new Set<string>();
  for (let i = 0; i + RUN_WORDS <= w.length; i++) {
    hashes.add(createHash("sha1").update(w.slice(i, i + RUN_WORDS).join(" ")).digest().readBigInt64BE(0).toString());
  }
  return hashes.size < MIN_RUNS ? [] : [...hashes];
}

/** Whether a turn is made mostly of runs aired before. */
export const isAired = (hashes: string[], airedBefore: Set<string>): boolean =>
  hashes.length > 0 && hashes.filter((h) => airedBefore.has(h)).length >= SHARE * hashes.length;

/** Whether a voice mostly speaks aired turns. */
export const isPromoVoice = (airedWords: number, judgedWords: number): boolean => airedWords >= MIN_AIRED_WORDS && airedWords >= SHARE * judgedWords;
