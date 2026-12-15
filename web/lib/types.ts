import type { SignalMarketTag } from "@/components/MarketTags";
import type { SignalMove } from "./signal-moves.ts";
import type { Label } from "./labels.ts";
import type { LiveState } from "./live.ts";

export const KINDS = ["announcement", "metric", "roadmap", "opinion", "fact"] as const;
export type Kind = (typeof KINDS)[number];
export type Polarity = "bullish" | "bearish" | "neutral" | "none";
export type EntityType = "asset" | "person" | "org" | "topic";
export type SourceKind = "rss" | "stream" | "coingecko" | "treasury" | "video" | "x";
export type Status = "ok" | "unverified" | "duplicate";
export type Attribution = "primary" | "reported";

export type EntityRef = { id: string; name: string; type: EntityType; symbol: string | null; role: "subject" | "mentioned"; image: string | null; headline: string | null; roles: Role[] };

/** A current job, such as CEO of Tesla; `org` is null when the title names it ("Treasury Secretary"). */
export type Role = { title: string; org: string | null };

/** Who or what an entity is, from Wikipedia/Wikidata (people, organisations) or CoinGecko (assets). */
export type Profile = {
  source: "wikipedia" | "coingecko" | "stream" | "manual" | "card";
  headline: string | null;
  summary: string | null;
  image: string | null;
  url: string | null;
  website: string | null;
  roles: Role[];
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
  /** The article's own picture (og:image), when its page declares one. */
  image: string | null;
  source: { id: string; kind: SourceKind; name: string };
  /** `said` is false when the name line falls back to the subject or the source because nobody is named.
   *  `evidence` is the transcript line a stream voice was named from. */
  speaker: {
    name: string;
    detail: string;
    avatar: string;
    image: string | null;
    entityId: string | null;
    said: boolean;
    role: string | null;
    evidence: string | null;
  };
  entities: EntityRef[];
  watch: { href: string; clock: string } | null;
  markets: SignalMarketTag[];
  moves: SignalMove[];
  status: Status;
  attribution: Attribution | null;
  label: Label | null;
  /** Other outlets whose item on this story was folded into this one (items.story_of). */
  alsoReportedBy: { name: string; url: string }[];
};

export type Voice = { name: string; role: string | null; evidence: string };

export type Segment = { speaker: string | null; t0: number; text: string };
export type Turn = { speaker: string | null; name: string | null; t0: number; text: string };

export type StreamSnapshot = {
  session: {
    id: string;
    sourceId: string;
    sourceName: string;
    videoId: string;
    status: "starting" | "live" | "stopped" | "error";
    startedAt: string | null;
    lastSegmentAt: string | null;
    state: LiveState;
  };
  turns: Turn[];
  /** Named voices of the session by diarization label. */
  voices: Record<string, Voice>;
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
  roles: Role[];
};

export type EntityDetail = {
  id: string;
  name: string;
  type: EntityType;
  /** Ticker of an asset, which is what gives the entity page a price chart; null for people and organisations. */
  symbol: string | null;
  /** Profile picture, falling back to the CoinGecko logo the registry keeps for assets. */
  image: string | null;
  aliases: number;
  xHandle: string | null;
  speakerHeadline: string | null;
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
    /** The feed's own summary; the page's paragraphs, when fetched, are in `text`. */
    excerpt: string | null;
    /** The article's paragraphs, blank-line separated, as read from its page. */
    text: string | null;
    image: string | null;
  };
  /** For a broadcast: the video and the transcript around the moment the claim was made. */
  moment: { videoId: string; start: number; turns: Turn[] } | null;
  siblings: SignalView[];
};
