import type { SourceKind } from "./types.ts";

export const SOURCE_GROUPS = ["x", "crypto", "macro", "live", "treasury", "videos"] as const;
export type SourceGroup = (typeof SOURCE_GROUPS)[number];

export const SOURCE_GROUP_LABEL: Record<SourceGroup, string> = {
  x: "X",
  crypto: "News",
  macro: "Macro & regulators",
  live: "Live",
  treasury: "Treasury",
  videos: "Videos",
};

/** A source row's feed group. Publisher feeds (central banks, regulators, statistics agencies) carry `about`, the
 *  entity that publishes them; every other RSS or CoinGecko feed is crypto news. */
export function sourceGroup(s: { kind: SourceKind; about: string | null }): SourceGroup {
  if (s.kind === "x") return "x";
  if (s.kind === "stream") return "live";
  if (s.kind === "treasury") return "treasury";
  // Links an operator added for the stream box to run (the youtube-links source).
  if (s.kind === "video") return "videos";
  if (s.kind === "rss" && s.about) return "macro";
  return "crypto";
}

/** `?source=` values; `news` and `rss` are the old News chip and still mean crypto news, `stream` the old Live chip. */
export function parseSourceGroup(raw: string | null): SourceGroup | null {
  if (raw === "news" || raw === "rss") return "crypto";
  if (raw === "stream") return "live";
  return SOURCE_GROUPS.includes(raw as SourceGroup) ? (raw as SourceGroup) : null;
}
