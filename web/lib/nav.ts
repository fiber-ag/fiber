export type SectionId = "voices" | "compare" | "people" | "topics" | "saved" | "feed" | "talks" | "predictions";
export type Section = {
  id: SectionId;
  href: string;
  label: string;
  holds: readonly string[];
  placement: "primary" | "overflow";
};

export const SECTIONS: readonly Section[] = [
  { id: "voices", href: "/", label: "Voices", holds: [], placement: "primary" },
  { id: "compare", href: "/compare", label: "Compare", holds: [], placement: "primary" },
  { id: "people", href: "/people", label: "People", holds: ["/voices"], placement: "primary" },
  { id: "topics", href: "/topics", label: "Topics", holds: ["/stories", "/companies"], placement: "primary" },
  { id: "saved", href: "/saved", label: "Saved", holds: [], placement: "primary" },
  { id: "feed", href: "/following", label: "Feed", holds: ["/claims"], placement: "overflow" },
  { id: "talks", href: "/talks", label: "Talks", holds: [], placement: "overflow" },
  { id: "predictions", href: "/predictions", label: "Predictions", holds: [], placement: "overflow" },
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
  if (path === "/") return "white";
  if (path === "/compare") return "dark";
  if (/^\/voices\/[^/]+$/.test(path)) return "warm";
  return null;
}
