import type { EntityType, Kind, Segment, SignalView, Turn } from "./types.ts";

export const KIND_LABEL: Record<Kind, string> = {
  announcement: "Announcement",
  metric: "Metric",
  roadmap: "Roadmap",
  opinion: "Opinion",
  fact: "Fact",
};

const SOURCE_NAMES: Record<string, string> = {
  coindesk: "CoinDesk",
  theblock: "The Block",
  decrypt: "Decrypt",
  cointelegraph: "Cointelegraph",
  "coingecko-news": "CoinGecko News",
  "coingecko-treasury": "CoinGecko Treasuries",
  "goldman-sachs-yt": "Goldman Sachs",
  "coindesk-yt": "CoinDesk",
  "blockworks-yt": "Blockworks",
  "bankless-yt": "Bankless",
  "bloomberg-live": "Bloomberg Live",
  "bloomberg-live-channel": "Bloomberg Live",
  "bloomberg-podcasts": "Bloomberg Podcasts",
  "yahoo-finance": "Yahoo Finance",
  "cnbc-international": "CNBC International",
  "fed-live": "Federal Reserve",
  "coindesk-live": "CoinDesk Live",
  "blockworks-live": "Blockworks Live",
  "bankless-live": "Bankless Live",
  "bloomberg-markets": "Bloomberg Markets",
  "bloomberg-economics": "Bloomberg Economics",
  "wsj-markets": "WSJ Markets",
  marketwatch: "MarketWatch",
  "nikkei-asia": "Nikkei Asia",
  businesswire: "Business Wire",
  prnewswire: "PR Newswire",
  "sec-8k": "SEC 8-K",
  "sec-form4": "SEC Form 4",
  "sec-press": "SEC",
  esma: "ESMA",
  "fed-press": "Federal Reserve",
  "fed-speeches": "Fed Speeches",
  "ecb-press": "ECB",
  boj: "Bank of Japan",
  boe: "Bank of England",
  "bls-empsit": "BLS Employment",
  "bls-cpi": "BLS CPI",
  "bls-ppi": "BLS PPI",
  "bls-jolts": "BLS JOLTS",
  "bls-eci": "BLS ECI",
  bea: "BEA",
};

// CoinGecko News relays other outlets' articles; these name the outlet from the article's host.
const OUTLETS: Record<string, string> = {
  "cryptobriefing.com": "Crypto Briefing",
  "panewslab.com": "PANews",
  "coin-turk.com": "Coin-Turk",
  "thedefiant.io": "The Defiant",
  "u.today": "U.Today",
  "cryptopotato.com": "CryptoPotato",
  "crypto.news": "crypto.news",
  "blockonomi.com": "Blockonomi",
  "bitcoinsistemi.com": "Bitcoin Sistemi",
  "cointribune.com": "Cointribune",
  "blockchainreporter.net": "Blockchain Reporter",
  "altcoinbuzz.io": "Altcoin Buzz",
  "lookonchain.com": "Lookonchain",
  "coindoo.com": "Coindoo",
  "crypto-news-flash.com": "Crypto News Flash",
};

/** The outlet that published an article, from its URL; an unlisted host shows as the host itself. */
export function outletName(url: string): string | null {
  try {
    const host = new URL(url).hostname.replace(/^(www|en)\./, "");
    return OUTLETS[host] ?? host;
  } catch {
    return null;
  }
}

/** A source's display name. For CoinGecko News, pass the article URL to name the outlet behind it. */
export function sourceName(id: string, url?: string | null): string {
  if (id === "coingecko-news" && url) {
    const outlet = outletName(url);
    if (outlet) return outlet;
  }
  return SOURCE_NAMES[id] ?? id.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export const ENTITY_TYPE_LABEL: Record<EntityType, string> = { asset: "Asset", org: "Organization", person: "Person", topic: "Topic" };

/** Registry ids carry their type: `p:` person, `o:` organisation, `cg:` asset. */
export function idType(id: string): EntityType {
  return id.startsWith("p:") ? "person" : id.startsWith("cg:") ? "asset" : "org";
}

export function entityHref(e: { id: string; type: EntityType }): string {
  return `/${e.type === "person" ? "people" : "companies"}/${encodeURIComponent(e.id)}`;
}

export function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

export function formatAgo(iso: string, now: number): string {
  const diff = Math.max(0, now - Date.parse(iso)) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** Joins consecutive segments from one voice; two labels the transcript named as the same person count as one voice. */
export function mergeTurns(segments: Segment[], names: Record<string, string> = {}): Turn[] {
  const turns: Turn[] = [];
  for (const seg of segments) {
    const text = seg.text.trim();
    if (!text) continue;
    const last = turns.at(-1);
    const name = (seg.speaker && names[seg.speaker]) || null;
    if (last && (last.name ?? last.speaker) === (name ?? seg.speaker)) last.text = `${last.text} ${text}`;
    else turns.push({ speaker: seg.speaker, name, t0: seg.t0, text });
  }
  return turns;
}

type Speaker = Omit<SignalView["speaker"], "image" | "evidence">;

/** The card name line of a stream signal: the voice's name from the transcript, else the registry speaker, else its label. */
export function streamSpeaker(
  source: string,
  label: string | null,
  named: { name: string; role: string | null; entityId: string | null } | null,
  entity: { id: string; name: string } | null,
): Speaker {
  const where = label ? `${source} · ${label}` : source;
  if (named) {
    return { name: named.name, detail: named.role ?? where, avatar: initials(named.name), entityId: named.entityId ?? entity?.id ?? null, said: true, role: named.role };
  }
  if (entity) return { name: entity.name, detail: where, avatar: initials(entity.name), entityId: entity.id, said: true, role: null };
  return { name: where, detail: "Live stream", avatar: label ?? initials(source), entityId: null, said: false, role: null };
}

const normalize = (s: string) =>
  s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();

const LINE = /^\[(?:(\d+):)?(\d+):(\d+)(?:\s+(S\d+))?\]\s*(.*)$/;

/** Finds the `[mm:ss S2] text` body line holding the quote; offset is seconds into the item. */
export function speakerFromQuote(body: string, quote: string): { speaker: string | null; offset: number } | null {
  const lines = body.split("\n").flatMap((raw) => {
    const m = LINE.exec(raw.trim());
    if (!m) return [];
    const offset = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    return [{ speaker: m[4] ?? null, offset, text: normalize(m[5]) }];
  });
  const q = normalize(quote);
  // Quotes can straddle two lines, so fall back to matching their opening words.
  const needles = [q, q.split(" ").slice(0, 8).join(" ")];
  for (const needle of needles) {
    if (!needle) continue;
    const hit = lines.find((l) => l.text.includes(needle));
    if (hit) return { speaker: hit.speaker, offset: hit.offset };
  }
  return null;
}

export function streamStart(url: string): number {
  const t = /[?&]t=(\d+)/.exec(url);
  return t ? Number(t[1]) : 0;
}

export function withStart(url: string, seconds: number): string {
  const t = Math.floor(seconds);
  return /[?&]t=\d+/.test(url) ? url.replace(/([?&]t=)\d+/, `$1${t}`) : `${url}${url.includes("?") ? "&" : "?"}t=${t}`;
}

/** The day heading a feed groups a claim under: Today, Yesterday, else a weekday and date, with the year once it differs. */
export function dayLabel(iso: string, now: number): string {
  const d = new Date(iso);
  const n = new Date(now);
  const day = (x: Date) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate());
  const diff = Math.round((day(n) - day(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() === n.getFullYear() ? {} : { year: "numeric" }) });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A statement without its "<speaker> says" lead, for a card whose header already names the speaker. The pipeline files
 * claims attributed ("Emmanuel Moulin says the ECB will…") so review can check the speaker; the card shows the speaker
 * once, above. Only reporting verbs that take a clause are dropped, and only when the lead names this speaker (full name
 * or surname, with a title before it), so "Crypto Michael predicts a rally" and other speakers' leads stay as filed.
 */
export function withoutSpeaker(statement: string, speaker: string | null | undefined): string {
  const parts = speaker?.trim().split(/\s+/) ?? [];
  if (!parts.length) return statement;
  const names = [...new Set([parts.join(" "), parts[parts.length - 1]])].map(escapeRe).join("|");
  const lead = new RegExp(`^[^.,;:!?]{0,80}?\\b(?:${names})(?:'s?)?\\s+(?:says|said|thinks|believes|argues|claims)\\s+(?:that\\s+)?`, "i");
  const rest = statement.replace(lead, "");
  return rest === statement || !rest ? statement : rest[0].toUpperCase() + rest.slice(1);
}
