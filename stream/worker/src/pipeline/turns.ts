import type { Segment } from "../contracts";
import { fold } from "./lines";

export interface Turn {
  t0: number;
  t1: number;
  speaker_id: string | null;
  text: string;
  /** The last word the turn holds: the segment and the word's index in it. */
  end: { segmentId: number; word: number };
}

/** One stored word; a segment with no words is one item at index 0 with the segment text and no speaker. */
export interface WordItem {
  segmentId: number;
  word: number;
  t0: number;
  t1: number;
  speaker_id: string | null;
  text: string;
}

export const MAX_TURN_CHARS = 600;

/** Every word of the segments, in order, with unlabelled words folded onto a neighbour's speaker as segmentsToLines does. */
export function wordItems(segments: Segment[]): WordItem[] {
  return segments.flatMap((segment) => {
    if (segment.words.length === 0) return [{ segmentId: segment.id, word: 0, t0: segment.t0, t1: segment.t1, speaker_id: null, text: segment.text }];
    const ids = fold(segment.words.map((w) => w.speaker_id));
    return segment.words.map((w, i) => ({ segmentId: segment.id, word: i, t0: w.t0, t1: w.t1, speaker_id: ids[i] ?? null, text: w.w }));
  });
}

/** Words joined while the resolved speaker stays the same, cut at a word boundary before maxChars. resolve maps a merged speaker to its survivor. */
export function buildTurns(items: WordItem[], resolve: (id: string | null) => string | null, maxChars: number = MAX_TURN_CHARS): Turn[] {
  const turns: Turn[] = [];
  let open: Turn | null = null;
  for (const item of items) {
    const speaker = resolve(item.speaker_id);
    const end = { segmentId: item.segmentId, word: item.word };
    if (open && open.speaker_id === speaker && open.text.length + 1 + item.text.length <= maxChars) {
      open.text = `${open.text} ${item.text}`;
      open.t1 = item.t1;
      open.end = end;
      continue;
    }
    open = { t0: item.t0, t1: item.t1, speaker_id: speaker, text: item.text, end };
    turns.push(open);
  }
  return turns;
}

/** The turns that may be emitted now: those ending at or before clock - settleS; when final, all of them. The last turn is held back unless final. */
export function settledTurns(turns: Turn[], opts: { clock: number; settleS: number; final: boolean }): Turn[] {
  if (opts.final) return turns;
  // The last turn may still grow, so it waits for a successor.
  // A prefix, not a filter: a turn that ends later than its successor must not let the successor pass it, or its words are skipped for good.
  const candidates = turns.slice(0, -1);
  const unsettled = candidates.findIndex((turn) => turn.t1 > opts.clock - opts.settleS);
  return unsettled === -1 ? candidates : candidates.slice(0, unsettled);
}
