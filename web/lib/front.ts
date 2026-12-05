import type { EntityRef, SignalView } from "./types.ts";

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

/** One entity's share of a run of claims: how many it is in, its most frequent co-subject, and its newest claim. */
export type Trend = { entity: EntityRef; claims: number; with: EntityRef | null; latest: SignalView };

/**
 * Every entity in `claims` (newest first), counted once per claim it appears in, most claims first with ties
 * broken by name, each with the entity it most often shares a claim with.
 */
export function tally(claims: SignalView[]): Trend[] {
  const rows = new Map<string, { entity: EntityRef; claims: number; latest: SignalView; peers: Map<string, { entity: EntityRef; n: number }> }>();
  for (const c of claims) {
    const ents = [...new Map(c.entities.map((e) => [e.id, e])).values()];
    for (const e of ents) {
      const row = rows.get(e.id) ?? { entity: e, claims: 0, latest: c, peers: new Map() };
      row.claims++;
      for (const p of ents) {
        if (p.id === e.id) continue;
        const peer = row.peers.get(p.id) ?? { entity: p, n: 0 };
        peer.n++;
        row.peers.set(p.id, peer);
      }
      rows.set(e.id, row);
    }
  }
  const byName = (a: { entity: EntityRef }, b: { entity: EntityRef }) => a.entity.name.localeCompare(b.entity.name);
  return [...rows.values()]
    .sort((a, b) => b.claims - a.claims || byName(a, b))
    .map((r) => ({
      entity: r.entity,
      claims: r.claims,
      latest: r.latest,
      with: [...r.peers.values()].sort((a, b) => b.n - a.n || byName(a, b))[0]?.entity ?? null,
    }));
}

/** What the claims keep returning to: entities in more than one claim. */
export function trending(claims: SignalView[], n: number): Trend[] {
  return tally(claims)
    .filter((t) => t.claims > 1)
    .slice(0, n);
}

/**
 * Coins worth a place in the price strip: stablecoins and tokenized loans sit near $1 and say nothing about the market,
 * and symbols with underscores are wrapped products, not coins.
 */
export function stripCoins<T extends { symbol: string; price: number }>(coins: T[], n: number): T[] {
  return coins.filter((c) => !c.symbol.includes("_") && Math.abs(c.price - 1) > 0.05).slice(0, n);
}

/**
 * The day's events: claims that announce something or set a date (announcements, roadmaps), major first, then the
 * most reported, then the newest, one per speaker.
 */
export function events(claims: SignalView[], n: number): SignalView[] {
  const weight = (c: SignalView) => (c.major ? 1000 : 0) + c.alsoReportedBy.length;
  const ranked = claims
    .filter((c) => c.kind === "announcement" || c.kind === "roadmap")
    .sort((a, b) => weight(b) - weight(a) || Date.parse(b.at) - Date.parse(a.at));
  return topStories(ranked, n).sort((a, b) => weight(b) - weight(a) || Date.parse(b.at) - Date.parse(a.at));
}
