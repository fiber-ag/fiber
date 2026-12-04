/** Lowercase with curly quotes straightened; every replacement is one character, so indices map back to the original. */
const fold = (s: string) => s.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').toLowerCase();
const words = (s: string) => fold(s).match(/[a-z0-9$%']{4,}/g) ?? [];

/** Below this share of the quote's words, no paragraph is taken to be its source. */
const MIN_OVERLAP = 0.6;

/**
 * Which paragraph a quote came from: the one containing it verbatim, else the one sharing the most of its words,
 * provided it shares at least MIN_OVERLAP of them; null when none does.
 */
export function quoteParagraph(paragraphs: string[], quote: string): number | null {
  const q = fold(quote.trim());
  if (!q) return null;
  const exact = paragraphs.findIndex((p) => fold(p).includes(q));
  if (exact >= 0) return exact;
  const want = new Set(words(quote));
  if (!want.size) return null;
  let best = { i: -1, share: 0 };
  paragraphs.forEach((p, i) => {
    const have = new Set(words(p));
    const share = [...want].filter((w) => have.has(w)).length / want.size;
    if (share > best.share) best = { i, share };
  });
  return best.share >= MIN_OVERLAP ? best.i : null;
}

export type Passage = { paragraphs: string[]; hit: number | null; complete: boolean };

/**
 * The part of an article a claim page shows: everything for public-domain sources, else the paragraph the quote came
 * from with `around` paragraphs either side, else the opening paragraphs when the quote cannot be placed.
 */
export function passage(text: string, quote: string, opts: { full: boolean; around?: number; lede?: number }): Passage {
  const all = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const hit = quoteParagraph(all, quote);
  if (opts.full) return { paragraphs: all, hit, complete: true };
  if (hit === null) {
    const lede = all.slice(0, opts.lede ?? 3);
    return { paragraphs: lede, hit: null, complete: lede.length === all.length };
  }
  const around = opts.around ?? 2;
  const from = Math.max(0, hit - around);
  const to = Math.min(all.length, hit + around + 1);
  return { paragraphs: all.slice(from, to), hit: hit - from, complete: from === 0 && to === all.length };
}

/** The paragraph split around the verbatim quote, for highlighting; one unmarked part when it is not verbatim. */
export function markQuote(paragraph: string, quote: string): { text: string; mark: boolean }[] {
  const at = fold(paragraph).indexOf(fold(quote.trim()));
  if (at < 0 || !quote.trim()) return [{ text: paragraph, mark: false }];
  const end = at + quote.trim().length;
  return [
    { text: paragraph.slice(0, at), mark: false },
    { text: paragraph.slice(at, end), mark: true },
    { text: paragraph.slice(end), mark: false },
  ].filter((p) => p.text);
}

/** US federal works carry no copyright, so a claim page may show a .gov release in full. */
export function isPublicDomain(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".gov");
  } catch {
    return false;
  }
}
