import { FEED_KINDS, type FeedKind } from "./claims.ts";
import { parseSourceGroup, type SourceGroup } from "./sources.ts";

export type FollowingView = {
  kind: FeedKind | null;
  sort: "reported" | null;
  source: SourceGroup | null;
  format: "article" | "stream" | null;
  outlet: string | null;
  /** The feed's /api/claims query, so later pages carry the same filters. */
  query: URLSearchParams;
};

/** Reads the all-claims feed's filters, ignoring retired scope parameters. */
export function followingView(p: URLSearchParams): FollowingView {
  const source = parseSourceGroup(p.get("source"));
  const raw = p.get("kind");
  const kind = FEED_KINDS.includes(raw as FeedKind) ? (raw as FeedKind) : null;
  const sort = p.get("sort") === "reported" ? "reported" : null;
  const format = p.get("format");
  const outlet = p.get("outlet")?.slice(0, 253) || null;
  const query = new URLSearchParams();
  if (source) query.set("source", source);
  if (kind) query.set("kind", kind);
  if (sort) query.set("sort", sort);
  const valid = format === "stream" || format === "article" ? format : null;
  if (valid) query.set("format", valid);
  if (outlet) query.set("outlet", outlet);
  return { kind, sort, source, format: valid, outlet, query };
}

/** A feed link with changed filters and default values omitted. */
export function followingHref(v: FollowingView, change: Partial<Pick<FollowingView, "kind" | "sort" | "source" | "format" | "outlet">>): string {
  const next = { ...v, ...change };
  const p = new URLSearchParams();
  if (next.source) p.set("source", next.source);
  if (next.kind) p.set("kind", next.kind);
  if (next.sort) p.set("sort", next.sort);
  if (next.format) p.set("format", next.format);
  if (next.outlet) p.set("outlet", next.outlet);
  const s = p.toString();
  return s ? `/following?${s}` : "/following";
}
