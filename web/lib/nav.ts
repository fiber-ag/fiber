export type SectionId = "voices" | "company" | "people";
export type Section = {
  id: SectionId;
  href: string;
  label: string;
  holds: readonly string[];
};

export const SECTIONS: readonly Section[] = [
  { id: "voices", href: "/", label: "Voices", holds: ["/compare", "/claims", "/topics", "/stories"] },
  { id: "company", href: "/companies", label: "Company", holds: [] },
  { id: "people", href: "/people", label: "People", holds: ["/voices"] },
];

/** Whether `path` is `base` or a page under it; "/" matches only itself. */
export function isUnder(path: string, base: string): boolean {
  if (base === "/") return path === "/";
  return path === base || path.startsWith(`${base}/`);
}

export function currentSection(path: string): Section | null {
  return SECTIONS.find((s) => [s.href, ...s.holds].some((base) => isUnder(path, base))) ?? null;
}

export type VoicesTheme = "white" | "dark" | "warm";

export function headerShellTheme(path: string): VoicesTheme | null {
  if (SECTIONS.some(s => s.href === path)) return "white";
  if (path === "/compare") return "dark";
  if (/^\/voices\/[^/]+$/.test(path)) return "warm";
  return null;
}
