import type { SignalView } from "./types.ts";

/**
 * The front page's top stories: claims flagged major first, then the most recent, newest first within each,
 * with one story per speaker so a single voice cannot fill the top of the page.
 */
export function topStories(claims: SignalView[], n: number): SignalView[] {
  const byTime = (a: SignalView, b: SignalView) => Date.parse(b.at) - Date.parse(a.at);
  const ranked = [...claims.filter((c) => c.major).sort(byTime), ...claims.filter((c) => !c.major).sort(byTime)];
  const seen = new Set<string>();
  const out: SignalView[] = [];
  for (const c of ranked) {
    const voice = c.speaker.entityId ?? c.speaker.name;
    if (seen.has(voice)) continue;
    seen.add(voice);
    out.push(c);
    if (out.length === n) break;
  }
  return out;
}

/** The lead is the highest-ranked top story with a picture, so the page opens on a photo when one exists; the rest follow in rank. */
export function frontLayout(claims: SignalView[], n: number): { lead: SignalView | null; side: SignalView[] } {
  const top = topStories(claims, n);
  const lead = top.find((c) => c.image) ?? top[0] ?? null;
  return { lead, side: top.filter((c) => c !== lead) };
}

/**
 * Coins worth a place in the price strip: stablecoins and tokenized loans sit near $1 and say nothing about the market,
 * and symbols with underscores are wrapped products, not coins.
 */
export function stripCoins<T extends { symbol: string; price: number }>(coins: T[], n: number): T[] {
  return coins.filter((c) => !c.symbol.includes("_") && Math.abs(c.price - 1) > 0.05).slice(0, n);
}
