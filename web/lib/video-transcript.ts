// A stored transcript as a reader wants it. Pure, so the server page and the tests share it.

/** One stored segment: seconds into the video, and the voice label the box gave it (null on YouTube captions). */
export type Seg = { t0: number; t1: number; text: string; speaker: string | null };
export type Paragraph = { start: number; text: string };
export type ReadableTurn = { speaker: string | null; start: number; paragraphs: Paragraph[] };

/** A paragraph closes at the first sentence end past this many words. */
const PARAGRAPH_WORDS = 35;
/** Text with no sentence ends (auto captions have none) is cut at this many. */
const MAX_PIECE_WORDS = 50;
// A sentence ends at . ? ! before a space, except after an initial (U.S., J.P.) or a title.
const SENTENCE_END = /(?<![.\s][A-Za-z]\.)(?<!\b(?:Mr|Ms|Mrs|Dr|St|vs)\.)(?<=[.?!]["'”’)]?)\s+/;
const endsSentence = (text: string) => /[.?!]["'”’)]?$/.test(text);
const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

type Piece = { speaker: string | null; start: number; text: string };

/** A segment's sentences, each timed by how far through the segment its text begins. */
function pieces(seg: Seg, speaker: string | null): Piece[] {
  const text = seg.text.trim().replace(/\s+/g, " ");
  if (!text) return [];
  const out: Piece[] = [];
  let offset = 0;
  for (const sentence of text.split(SENTENCE_END)) {
    out.push({ speaker, start: seg.t0 + ((seg.t1 - seg.t0) * offset) / text.length, text: sentence });
    offset += sentence.length + 1;
  }
  return out;
}

/**
 * Consecutive segments by one voice form a turn, and a long turn breaks into timed paragraphs at sentence ends.
 * `who` maps a label to the voice it stands for now, so two labels the box merged read as one turn.
 */
export function readableTurns(segments: Seg[], who: (label: string | null) => string | null = (l) => l): ReadableTurn[] {
  const turns: ReadableTurn[] = [];
  let open = false;
  for (const seg of segments) {
    for (const piece of pieces(seg, who(seg.speaker))) {
      let turn = turns[turns.length - 1];
      if (!turn || turn.speaker !== piece.speaker) {
        turn = { speaker: piece.speaker, start: piece.start, paragraphs: [] };
        turns.push(turn);
        open = false;
      }
      const last = turn.paragraphs[turn.paragraphs.length - 1];
      if (open && last) last.text = `${last.text} ${piece.text}`;
      else turn.paragraphs.push({ start: piece.start, text: piece.text });
      const words = wordCount(turn.paragraphs[turn.paragraphs.length - 1].text);
      open = !((words >= PARAGRAPH_WORDS && endsSentence(piece.text)) || words >= MAX_PIECE_WORDS);
    }
  }
  return turns;
}

/** Which of the sorted `starts` is playing at `time`: the last at or before it, or -1 before the first. */
export function activeParagraph(starts: number[], time: number): number {
  let low = 0, high = starts.length - 1, found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= time) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}

export type Talk = { speaker: string | null; talkS: number; firstAt: number; share: number };

/** How long each voice holds the floor, when it is first heard and its share of all talk; most talk first. */
export function talkBySpeaker(segments: Seg[], who: (label: string | null) => string | null = (l) => l): Talk[] {
  const by = new Map<string | null, { talkS: number; firstAt: number }>();
  let total = 0;
  for (const s of segments) {
    const key = who(s.speaker);
    const len = Math.max(0, s.t1 - s.t0);
    const cur = by.get(key) ?? { talkS: 0, firstAt: s.t0 };
    by.set(key, { talkS: cur.talkS + len, firstAt: Math.min(cur.firstAt, s.t0) });
    total += len;
  }
  return [...by].map(([speaker, t]) => ({ speaker, ...t, share: total > 0 ? t.talkS / total : 0 })).sort((a, b) => b.talkS - a.talkS);
}
