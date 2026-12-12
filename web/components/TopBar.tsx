"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";

/** The bar over every reader page: one search for people, topics and exact words (⌘K / Ctrl K), and topic tracking. */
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
    <div className="sticky top-12 z-30 flex h-[72px] items-center gap-4 border-b border-line bg-bg px-4 sm:px-8 lg:top-0 lg:h-[84px] lg:px-[42px]">
      <form action="/search" role="search" className="relative min-w-0 flex-1 sm:max-w-[530px]">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className="pointer-events-none absolute top-1/2 left-4 size-[20px] -translate-y-1/2 text-ink-soft" aria-hidden>
          <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
        </svg>
        <input
          ref={input}
          key={q ?? ""}
          type="search"
          name="q"
          defaultValue={q ?? ""}
          placeholder="Search people, topics or quotes"
          aria-label="Search people, topics or exact words"
          className="h-11 w-full rounded-[10px] bg-surface pr-2 sm:pr-14 pl-12 text-[16px] text-ink placeholder:text-ink-soft focus:bg-bg focus:ring-1 focus:ring-line focus:outline-none"
        />
        <kbd className="pointer-events-none absolute top-1/2 right-4 hidden -translate-y-1/2 font-sans text-[13px] text-ink-soft sm:block">⌘ K</kbd>
      </form>
      <Link href="/topics" aria-label="Track a topic" className="ml-auto flex shrink-0 items-center gap-3 text-[16px] text-ink-soft hover:text-ink">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" className="size-[18px]" aria-hidden>
          <path d="M12 5v14M5 12h14" />
        </svg>
        <span className="hidden sm:inline">Track a topic</span>
      </Link>
    </div>
  );
}
