"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";

export function SearchField() {
  const path = usePathname();
  const params = useSearchParams();
  const q = path === "/search" || path === "/stories" ? params.get("q") : null;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <form action="/search" role="search" className="relative min-w-0 flex-1">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--nav-muted)]"
        aria-hidden
      >
        <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
      </svg>
      <input
        ref={input}
        key={path + "?" + (q ?? "")}
        type="search"
        name="q"
        defaultValue={q ?? ""}
        placeholder="Search people or quotes"
        aria-label="Search stories, people, topics or exact words"
        className="h-9 w-full rounded-lg bg-[var(--nav-well)] pr-2 pl-9 text-base placeholder:text-[var(--nav-muted)] focus:ring-1 focus:ring-accent focus:outline-none sm:pr-12 sm:text-sm"
      />
      <kbd
        className="pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 font-sans text-xs text-[var(--nav-muted)] sm:block"
      >
        ⌘ K
      </kbd>
    </form>
  );
}
