import { parseSourceGroup, SOURCE_GROUP_LABEL, SOURCE_GROUPS, type SourceGroup } from "./sources.ts";
import { KINDS, type Kind } from "./types.ts";

/** `all` adds unverified and duplicate signals; `q` searches statement, quote and entity or speaker names. */
export type Filter = { kind: Kind | null; major: boolean; source: SourceGroup | null; all: boolean; unlabelled: boolean; q: string | null };

type Params = Record<string, string | string[] | undefined>;

export function parseFilter(params: Params | URLSearchParams): Filter {
  const get = (k: string) => {
    const v = params instanceof URLSearchParams ? params.get(k) : params[k];
    return Array.isArray(v) ? v[0] : (v ?? null);
  };
  const kind = get("kind");
  const q = get("q")?.trim().slice(0, 200) || null;
  return {
    kind: KINDS.includes(kind as Kind) ? (kind as Kind) : null,
    major: get("major") === "1",
    source: parseSourceGroup(get("source")),
    all: get("all") === "1",
    unlabelled: get("unlabelled") === "1",
    q,
  };
}

export function filterParams(f: Filter): URLSearchParams {
  const p = new URLSearchParams();
  if (f.q) p.set("q", f.q);
  if (f.kind) p.set("kind", f.kind);
  if (f.major) p.set("major", "1");
  if (f.source) p.set("source", f.source);
  if (f.all) p.set("all", "1");
  if (f.unlabelled) p.set("unlabelled", "1");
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

export const SOURCE_CHIPS: { source: SourceGroup | null; label: string }[] = [
  { source: null, label: "All" },
  ...SOURCE_GROUPS.map((source) => ({ source, label: SOURCE_GROUP_LABEL[source] })),
];
