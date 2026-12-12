"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";

/** The bar over every reader page: one search for stories, people, topics and exact words (⌘K / Ctrl K), and the way to stories. */
export function TopBar({ q }: { q?: string | null }) {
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
    <div className="sticky top-12 z-30 flex h-14 items-center gap-4 border-b border-line bg-bg px-4 sm:px-6 lg:top-0">
      <form action="/search" role="search" className="relative min-w-0 flex-1 sm:max-w-[480px]">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className="pointer-events-none absolute top-1/2 left-3 size-[16px] -translate-y-1/2 text-ink-soft" aria-hidden>
          <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
        </svg>
        <input
          ref={input}
          key={q ?? ""}
          type="search"
          name="q"
          defaultValue={q ?? ""}
          placeholder="Search stories, people or quotes"
          aria-label="Search stories, people, topics or exact words"
          className="h-9 w-full rounded-lg bg-surface pr-2 pl-9 text-[16px] text-ink sm:pr-12 sm:text-[14px] placeholder:text-ink-soft focus:bg-bg focus:ring-1 focus:ring-line focus:outline-none"
        />
        <kbd className="pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 font-sans text-[12px] text-ink-faint sm:block">⌘ K</kbd>
      </form>
      <Link href="/topics" aria-label="Browse stories" className="ml-auto flex min-h-9 min-w-9 shrink-0 items-center justify-center gap-2 text-[14px] text-ink-soft hover:text-ink">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" className="size-[18px] sm:size-[15px]" aria-hidden>
          <path d="M4 6h16M4 12h16M4 18h10" />
        </svg>
        <span className="hidden sm:inline">Browse stories</span>
      </Link>
    </div>
  );
}
