import type { SignalMarketTag } from "@/components/MarketTags";
import type { SignalMove } from "./signal-moves.ts";
export const KINDS = ["announcement", "metric", "roadmap", "opinion", "fact"] as const;
export type Kind = (typeof KINDS)[number];
export type Polarity = "bullish" | "bearish" | "neutral" | "none";
export type EntityType = "asset" | "person" | "org";
export type SourceKind = "rss" | "stream" | "coingecko" | "treasury";

export type EntityRef = { id: string; name: string; type: EntityType; role: "subject" | "mentioned"; image: string | null; headline: string | null };

/** Who or what an entity is, from Wikipedia/Wikidata (people, organisations) or CoinGecko (assets). */
export type Profile = {
  source: "wikipedia" | "coingecko";
  headline: string | null;
  summary: string | null;
  image: string | null;
  url: string | null;
  website: string | null;
};

export type SignalView = {
  id: number;
  cursor: string;
  statement: string;
  kind: Kind;
  polarity: Polarity;
  major: boolean;
  quote: string;
  at: string;
  url: string;
  title: string;
  source: { id: string; kind: SourceKind; name: string };
  speaker: { name: string; detail: string; avatar: string; image: string | null; entityId: string | null };
  entities: EntityRef[];
  watch: { href: string; clock: string } | null;
  markets: SignalMarketTag[];
  moves: SignalMove[];
};

export type Segment = { speaker: string | null; t0: number; text: string };
export type Turn = { speaker: string | null; name: string | null; t0: number; text: string };

export type StreamSnapshot = {
  session: { id: string; sourceId: string; sourceName: string; videoId: string; status: "starting" | "live" | "stopped" | "error"; startedAt: string | null };
  turns: Turn[];
};

export type EntitySummary = {
  id: string;
  name: string;
  type: EntityType;
  total: number;
  said: number;
  about: number;
  lastAt: string;
  latest: string;
  latestSaid: boolean;
  image: string | null;
  headline: string | null;
};

export type EntityDetail = {
  id: string;
  name: string;
  type: EntityType;
  aliases: number;
  xHandle: string | null;
  profile: Profile | null;
};

/** One claim with the article it came from and the other claims extracted from that article. */
export type SignalDetail = {
  signal: SignalView;
  article: {
    title: string;
    url: string;
    source: SignalView["source"];
    publishedAt: string | null;
    ingestedAt: string;
    excerpt: string | null;
  };
  siblings: SignalView[];
};
