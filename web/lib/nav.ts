export type SectionId = "home" | "stories" | "people" | "topics";
export type Section = {
  id: SectionId;
  href: string;
  label: string;
  holds: readonly string[];
};

export const SECTIONS: readonly Section[] = [
  { id: "home", href: "/", label: "Home", holds: ["/compare", "/claims"] },
  { id: "stories", href: "/topics", label: "Stories", holds: ["/stories"] },
  { id: "people", href: "/people", label: "People", holds: ["/voices"] },
  { id: "topics", href: "/solana", label: "Companies", holds: ["/companies", "/topics"] },
];

/** Whether `path` is `base` or a page under it; "/" matches only itself. */
export function isUnder(path: string, base: string): boolean {
  if (base === "/") return path === "/";
  return path === base || path.startsWith(`${base}/`);
}

export function currentSection(path: string): Section | null {
  return SECTIONS.find(s => s.href === path)
    ?? SECTIONS.find(s => s.holds.some(base => isUnder(path, base)))
    ?? SECTIONS.find(s => isUnder(path, s.href))
    ?? null;
}
