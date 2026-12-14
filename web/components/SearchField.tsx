"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

const DEBOUNCE_MS = 250;

export function SearchField() {
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const base = path === "/stories" ? "/stories" : "/search";
  const urlQ = path === base ? params.get("q") ?? "" : "";
  const [value, setValue] = useState(urlQ);
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // The URL changes without typing on links such as "Did you mean" or a nav click.
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(urlQ);
  }, [urlQ]);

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

  const go = (q: string) => {
    clearTimeout(timer.current);
    const trimmed = q.trim();
    if (!trimmed && path !== base) return;
    const href = trimmed ? `${base}?${new URLSearchParams({ q: trimmed })}` : base;
    if (path === base) router.replace(href, { scroll: false });
    else router.push(href);
  };

  const onChange = (q: string) => {
    setValue(q);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => go(q), DEBOUNCE_MS);
  };

  return (
    <form
      action={base}
      role="search"
      className="relative min-w-0 flex-1"
      onSubmit={(e) => {
        e.preventDefault();
        go(value);
      }}
    >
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
        type="search"
        name="q"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && input.current?.blur()}
        autoComplete="off"
        placeholder="Search people or quotes"
        aria-label="Search stories, people, topics or exact words"
        className="h-9 w-full rounded-lg bg-[var(--nav-well)] pr-2 pl-9 text-base placeholder:text-[var(--nav-muted)] focus:ring-1 focus:ring-accent focus:outline-none sm:pr-16 sm:text-sm [&::-webkit-search-cancel-button]:hidden"
      />
      <div className="absolute top-1/2 right-3 flex -translate-y-1/2 items-center gap-2">
        {value && (
          <button
            type="button"
            aria-label="Clear search"
            className="text-[var(--nav-muted)] hover:text-[var(--nav-ink)]"
            onClick={() => {
              setValue("");
              go("");
              input.current?.focus();
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" className="size-3.5" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        )}
        <kbd className="pointer-events-none hidden font-sans text-xs text-[var(--nav-muted)] sm:block">⌘ K</kbd>
      </div>
    </form>
  );
}
