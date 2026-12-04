export const KINDS = ["announcement", "metric", "roadmap", "opinion", "fact"] as const;
export type Kind = (typeof KINDS)[number];
export type Polarity = "bullish" | "bearish" | "neutral" | "none";
export type EntityType = "asset" | "person" | "org";
export type SourceKind = "rss" | "stream" | "coingecko" | "treasury";

export type EntityRef = { id: string; name: string; type: EntityType; role: "subject" | "mentioned" };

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
  speaker: { name: string; detail: string; avatar: string; entityId: string | null };
  entities: EntityRef[];
  watch: { href: string; clock: string } | null;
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
};

export type EntityDetail = {
  id: string;
  name: string;
  type: EntityType;
  aliases: number;
  xHandle: string | null;
};
