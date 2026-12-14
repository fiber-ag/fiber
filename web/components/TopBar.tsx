"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";

export function SearchField({ q, className = "", themed = false }: { q?: string | null; className?: string; themed?: boolean }) {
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
    <form action="/search" role="search" className={`relative min-w-0 ${className}`}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        className={`pointer-events-none absolute top-1/2 left-3 size-[16px] -translate-y-1/2 ${themed ? "text-[var(--nav-muted)]" : "text-ink-soft"}`}
        aria-hidden
      >
        <path d="M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0" />
      </svg>
      <input
        ref={input}
        key={q ?? ""}
        type="search"
        name="q"
        defaultValue={q ?? ""}
        placeholder={themed ? "Search people or quotes" : "Search stories, people or quotes"}
        aria-label="Search stories, people, topics or exact words"
        className={`h-9 w-full rounded-lg pl-9 text-[16px] sm:text-[14px] focus:ring-1 focus:outline-none ${themed ? "pr-12 bg-[var(--nav-well)] text-[var(--nav-ink)] placeholder:text-[var(--nav-muted)] focus:ring-[var(--nav-accent)]" : "pr-2 sm:pr-12 bg-surface text-ink placeholder:text-ink-soft focus:bg-bg focus:ring-line"}`}
      />
      <kbd
        className={`pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 font-sans text-[12px] ${themed ? "text-[var(--nav-muted)]" : "hidden text-ink-faint sm:block"}`}
      >
        ⌘ K
      </kbd>
    </form>
  );
}

export function TopBar({ q }: { q?: string | null }) {
  return (
    <div className="sticky top-12 z-30 flex h-14 items-center gap-4 border-b border-line bg-bg px-4 sm:px-6 lg:top-0">
      <SearchField q={q} className="flex-1 sm:max-w-[480px]" />
      <Link
        href="/topics?list=trending"
        aria-label="Browse stories"
        className="ml-auto flex min-h-9 min-w-9 shrink-0 items-center justify-center gap-2 text-[14px] text-ink-soft hover:text-ink"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          className="size-[18px] sm:size-[15px]"
          aria-hidden
        >
          <path d="M4 6h16M4 12h16M4 18h10" />
        </svg>
        <span className="hidden sm:inline">Browse stories</span>
      </Link>
    </div>
  );
}
