import type { EntityType, Kind, Segment, SourceKind, Turn } from "./types.ts";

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
  "bloomberg-live": "Bloomberg Live",
};

export function sourceName(id: string): string {
  return SOURCE_NAMES[id] ?? id.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export const ENTITY_TYPE_LABEL: Record<EntityType, string> = { asset: "Asset", org: "Organization", person: "Person" };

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

export function mergeTurns(segments: Segment[]): Turn[] {
  const turns: Turn[] = [];
  for (const seg of segments) {
    const text = seg.text.trim();
    if (!text) continue;
    const last = turns.at(-1);
    if (last && last.speaker === seg.speaker) last.text = `${last.text} ${text}`;
    else turns.push({ speaker: seg.speaker, t0: seg.t0, text });
  }
  return turns;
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

export function sourceKindLabel(kind: SourceKind): string {
  return kind === "stream" ? "Live stream" : "News";
}
