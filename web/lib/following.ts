import { FEED_KINDS, type FeedKind } from "./claims.ts";
import { parseSourceGroup, type SourceGroup } from "./sources.ts";

/** Whose claims the Following page shows: everyone (the default), or only the people this reader follows. */
export type Scope = "everyone" | "following";

export type FollowingView = {
  scope: Scope;
  kind: FeedKind | null;
  sort: "reported" | null;
  /** A source filter, only ever on the Everyone feed. */
  source: SourceGroup | null;
  format: "article" | "stream" | null;
  outlet: string | null;
  /** The feed's /api/claims query, so later pages carry the same filters. */
  query: URLSearchParams;
};

/**
 * Reads the Following page's URL. Everyone unless it asks for `scope=following`; a source filter means Everyone even
 * then: the old Stories source links (/?source=, now forwarded here) and the old All claims page (/claims?source=) land
 * there. The old explicit `scope=everyone` reads as the default.
 */
export function followingView(p: URLSearchParams, people: string[]): FollowingView {
  const source = parseSourceGroup(p.get("source"));
  const scope: Scope = p.get("scope") === "following" && !source ? "following" : "everyone";
  const raw = p.get("kind");
  const kind = FEED_KINDS.includes(raw as FeedKind) ? (raw as FeedKind) : null;
  const sort = p.get("sort") === "reported" ? "reported" : null;
  const format = p.get("format");
  const outlet = p.get("outlet")?.slice(0, 253) || null;
  const query = new URLSearchParams();
  if (scope === "following") for (const id of people) query.append("speaker", id);
  if (source) query.set("source", source);
  if (kind) query.set("kind", kind);
  if (sort) query.set("sort", sort);
  const valid = format === "stream" || format === "article" ? format : null;
  if (valid) query.set("format", valid);
  if (outlet) query.set("outlet", outlet);
  return { scope, kind, sort, source, format: valid, outlet, query };
}

/** The page's link for `v` with some values changed; the default of each is left out. Following drops the source. */
export function followingHref(v: FollowingView, change: Partial<Pick<FollowingView, "scope" | "kind" | "sort" | "source" | "format" | "outlet">>): string {
  const next = { ...v, ...change };
  const p = new URLSearchParams();
  if (next.scope === "following") p.set("scope", "following");
  if (next.scope === "everyone" && next.source) p.set("source", next.source);
  if (next.kind) p.set("kind", next.kind);
  if (next.sort) p.set("sort", next.sort);
  if (next.format) p.set("format", next.format);
  if (next.outlet) p.set("outlet", next.outlet);
  const s = p.toString();
  return s ? `/following?${s}` : "/following";
}
