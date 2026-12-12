/** A reader section in the sidebar; it is also current on the older pages it now holds (`holds`). */
export type Section = { href: string; label: string; holds: string[] };

/** The sidebar's primary sections, in order. Topics is home and holds Stories and Companies; Claims live under Following. */
export const SECTIONS: Section[] = [
  { href: "/", label: "Topics", holds: ["/topics", "/stories", "/companies"] },
  { href: "/following", label: "Following", holds: ["/claims"] },
  { href: "/people", label: "People", holds: [] },
  { href: "/talks", label: "Talks", holds: [] },
  { href: "/predictions", label: "Predictions", holds: [] },
  { href: "/saved", label: "Saved", holds: [] },
];

/** Whether `path` is `base` or a page under it; "/" matches only itself. */
export function isUnder(path: string, base: string): boolean {
  if (base === "/") return path === "/";
  return path === base || path.startsWith(`${base}/`);
}

/** The primary section that owns `path`, or null for pages outside them (search, developer tools). */
export function currentSection(path: string): Section | null {
  return SECTIONS.find((s) => [s.href, ...s.holds].some((base) => isUnder(path, base))) ?? null;
}
