export type SectionId = "voices" | "topics" | "people";
export type Section = {
  id: SectionId;
  href: string;
  label: string;
  holds: readonly string[];
};

export const SECTIONS: readonly Section[] = [
  { id: "voices", href: "/", label: "Voices", holds: ["/compare", "/claims"] },
  { id: "topics", href: "/topics", label: "Topics", holds: ["/stories"] },
  { id: "people", href: "/people", label: "People", holds: ["/voices", "/companies"] },
];

/** Whether `path` is `base` or a page under it; "/" matches only itself. */
export function isUnder(path: string, base: string): boolean {
  if (base === "/") return path === "/";
  return path === base || path.startsWith(`${base}/`);
}

export function currentSection(path: string): Section | null {
  return SECTIONS.find((s) => [s.href, ...s.holds].some((base) => isUnder(path, base))) ?? null;
}

export function usesReaderHeader(path: string): boolean {
  return path === "/compare" || path === "/companies" || SECTIONS.some(s => s.href === path) || /^\/(people|voices|stories)\/[^/]+$/.test(path);
}
