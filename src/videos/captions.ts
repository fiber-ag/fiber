export type CaptionSeg = { t0: number; t1: number; text: string };

const GAP_MS = 800;
const MAX_WORDS = 40;
const BRACKET_TOKEN = /\[[^\]]*\]/g;
const SENTENCE_END = /[.?!]$/;
const MULTI_SPEAKER = /[,&|]|\s(?:and|x)\s|panel/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractWords(json3: unknown): { tMs: number; word: string }[] {
  if (!isRecord(json3) || !Array.isArray(json3.events)) return [];
  const words: { tMs: number; word: string }[] = [];
  let lastMs = -Infinity;
  for (const ev of json3.events) {
    if (!isRecord(ev) || typeof ev.tStartMs !== 'number' || !Number.isFinite(ev.tStartMs) || !Array.isArray(ev.segs)) continue;
    for (const seg of ev.segs) {
      if (!isRecord(seg) || typeof seg.utf8 !== 'string') continue;
      const cleaned = seg.utf8.replace(BRACKET_TOKEN, ' ').trim();
      if (!cleaned) continue;
      const offsetMs = typeof seg.tOffsetMs === 'number' && Number.isFinite(seg.tOffsetMs) ? seg.tOffsetMs : 0;
      const tMs = Math.max(lastMs, ev.tStartMs + offsetMs);
      lastMs = tMs;
      for (const word of cleaned.split(/\s+/)) words.push({ tMs, word });
    }
  }
  return words;
}

export function captionSegments(json3: unknown): CaptionSeg[] {
  const segments: CaptionSeg[] = [];
  let words: string[] = [];
  let startMs = 0;
  let endMs = 0;

  const flush = () => {
    if (words.length === 0) return;
    segments.push({ t0: startMs / 1000, t1: endMs / 1000, text: words.join(' ') });
    words = [];
  };

  for (const { tMs, word } of extractWords(json3)) {
    if (words.length > 0 && (tMs - endMs >= GAP_MS || words.length >= MAX_WORDS)) flush();
    if (words.length === 0) startMs = tMs;
    endMs = tMs;
    words.push(word);
    if (SENTENCE_END.test(word)) flush();
  }
  flush();
  return segments;
}

export function titleSpeaker(title: string): { name: string; org: string | null } | null {
  const split = /^(.*\S)\s+-\s+(.+)$/.exec(title.trim());
  if (!split) return null;
  const rhs = split[2].trim();
  const withOrg = /^(.+?)\s*\(([^()]+)\)$/.exec(rhs);
  const rawName = (withOrg ? withOrg[1] : rhs).trim();
  const org = withOrg ? withOrg[2].trim() || null : null;
  if (MULTI_SPEAKER.test(rawName)) return null;
  const words = rawName.split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  return { name: words.join(' '), org };
}
