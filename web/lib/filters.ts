import { KINDS, type Kind, type SourceKind } from "./types.ts";

export type Filter = { kind: Kind | null; major: boolean; source: SourceKind | null };

type Params = Record<string, string | string[] | undefined>;

const SOURCE_PARAM: Record<string, SourceKind> = { news: "rss", live: "stream" };

export function parseFilter(params: Params | URLSearchParams): Filter {
  const get = (k: string) => {
    const v = params instanceof URLSearchParams ? params.get(k) : params[k];
    return Array.isArray(v) ? v[0] : (v ?? null);
  };
  const kind = get("kind");
  return {
    kind: KINDS.includes(kind as Kind) ? (kind as Kind) : null,
    major: get("major") === "1",
    source: SOURCE_PARAM[get("source") ?? ""] ?? null,
  };
}

export function filterParams(f: Filter): URLSearchParams {
  const p = new URLSearchParams();
  if (f.kind) p.set("kind", f.kind);
  if (f.major) p.set("major", "1");
  if (f.source) p.set("source", f.source === "rss" ? "news" : "live");
  return p;
}

export const KIND_CHIPS: { kind: Kind | null; label: string }[] = [
  { kind: null, label: "Everything" },
  { kind: "announcement", label: "Announcements" },
  { kind: "metric", label: "Numbers" },
  { kind: "roadmap", label: "Roadmap" },
  { kind: "opinion", label: "Opinions" },
  { kind: "fact", label: "Facts" },
];

export const SOURCE_CHIPS: { source: SourceKind | null; label: string }[] = [
  { source: null, label: "All" },
  { source: "rss", label: "News" },
  { source: "stream", label: "Live" },
];
