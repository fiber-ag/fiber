export type SectionId = "voices" | "topics" | "people" | "solana" | "memory";
export type Section = {
  id: SectionId;
  href: string;
  label: string;
  holds: readonly string[];
};

export const SECTIONS: readonly Section[] = [
  { id: "voices", href: "/", label: "Voices", holds: ["/compare", "/claims"] },
  { id: "topics", href: "/topics", label: "Topics", holds: ["/stories"] },
  { id: "people", href: "/people", label: "People", holds: ["/voices"] },
  { id: "solana", href: "/solana", label: "Markets", holds: ["/companies"] },
  { id: "memory", href: "/memory", label: "Lookback", holds: [] },
];

/** Whether `path` is `base` or a page under it; "/" matches only itself. */
export function isUnder(path: string, base: string): boolean {
  if (base === "/") return path === "/";
  return path === base || path.startsWith(`${base}/`);
}

export function currentSection(path: string): Section | null {
  return SECTIONS.find((s) => [s.href, ...s.holds].some((base) => isUnder(path, base))) ?? null;
}
