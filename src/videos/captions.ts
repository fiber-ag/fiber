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

const NOT_A_PERSON = new Set(['foundation', 'labs', 'inc', 'inc.', 'protocol', 'network', 'capital', 'ventures', 'summit', 'keynote', 'panel', 'solana', 'breakpoint', 'update', 'livestream', 'recap', 'day', 'webinar', 'finance', 'talk', 'tech', 'product', 'workshop', 'session', 'demo', 'platform', 'mobile', 'the', 'of', 'and', 'with']);

// A person's name is 2 to 4 capitalised words with no digits and no organisation word; anything else would credit a talk to a non-person.
function personName(raw: string): string | null {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (MULTI_SPEAKER.test(name)) return null;
  const words = name.split(' ');
  if (words.length < 2 || words.length > 4) return null;
  if (!words.every((w) => /^\p{Lu}[\p{L}'.-]*$/u.test(w)) || words.some((w) => NOT_A_PERSON.has(w.toLowerCase()))) return null;
  return name;
}

// The single speaker a talk title names, in the channel's formats:
//   "<talk> - <Name> (<Org>)", optionally followed by " - Ep #5"
//   "<talk> w/ <Name> (<Org>)" and "<talk>, with <Name> of <Org>"
//   "<talk>: <Org> (<Name>)" and "<talk> (<Name> - <Org>)"
// A title naming two people, a panel or fireside, a dash with no org, or no person gives null.
export function titleSpeaker(title: string): { name: string; org: string | null } | null {
  if (/fireside|panel|conversation|debate|interview|\bvs\.?\s/i.test(title)) return null;
  const t = title.trim().replace(/\s+-\s+Ep\s*#?\d+$/i, '');
  const dashOrg = /\s(?:-|w\/)\s+((?:(?!\s-\s)[^():])+?)\s*\(([^()]+)\)$/.exec(t);
  if (dashOrg) {
    const name = personName(dashOrg[1]);
    return name ? { name, org: dashOrg[2].trim() || null } : null;
  }
  const withOf = /,?\s+with\s+(.+?)\s+of\s+(.+)$/.exec(t);
  if (withOf) {
    const name = personName(withOf[1]);
    return name ? { name, org: withOf[2].trim() } : null;
  }
  const paren = /\(([^()]+)\)$/.exec(t);
  if (paren) {
    if (MULTI_SPEAKER.test(paren[1]) || (t.match(/\(/g) ?? []).length > 1) return null;
    const [who, org] = paren[1].split(/\s+-\s+/);
    const name = personName(who);
    if (!name) return null;
    const before = /:\s*([^:()]+?)\s*\($/.exec(t.slice(0, paren.index + 1));
    return { name, org: org?.trim() || before?.[1].trim() || null };
  }
  return null;
}
