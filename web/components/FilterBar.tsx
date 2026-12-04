"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { KIND_CHIPS, filterParams, type Filter } from "@/lib/filters";

function Chip({ href, on, children, small = false }: { href: string; on: boolean; children: React.ReactNode; small?: boolean }) {
  return (
    <Link
      href={href}
      scroll={false}
      aria-current={on ? "true" : undefined}
      className={`shrink-0 rounded-full border font-medium ${small ? "px-2.5 py-0.5 text-[13px]" : "px-3 py-1 text-sm"} ${
        on ? "border-accent bg-accent-chip text-accent" : "border-line bg-surface text-ink-soft hover:text-ink"
      }`}
    >
      {children}
    </Link>
  );
}

/** `/` anywhere outside a text field focuses the search box. */
function useSlashFocus(ref: React.RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return;
      e.preventDefault();
      ref.current?.focus();
      ref.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ref]);
}

/** `keep` carries page-level params (the people tab, a topic or speaker picked in a panel) through filter changes. */
export function FilterBar({ filter, basePath, keep = {} }: { filter: Filter; basePath: string; keep?: Record<string, string> }) {
  const router = useRouter();
  const search = useRef<HTMLInputElement>(null);
  useSlashFocus(search);
  const href = (next: Filter) => {
    const p = filterParams(next);
    for (const [k, v] of Object.entries(keep)) p.set(k, v);
    const q = p.toString();
    return q ? `${basePath}?${q}` : basePath;
  };
  const go = (next: Filter) => router.push(href(next), { scroll: false });

  // One row for readers: claim type on the left, search on the right. Reviewer filters (source, major, unlabelled,
  // unverified) still parse from the URL but have no controls here.
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {KIND_CHIPS.map((c) => (
          <Chip key={c.label} small href={href({ ...filter, kind: c.kind })} on={filter.kind === c.kind}>
            {c.label}
          </Chip>
        ))}
      </div>
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          go({ ...filter, q: search.current?.value.trim() || null });
        }}
        className="relative ml-auto w-full sm:w-64"
      >
        <input
          ref={search}
          key={filter.q ?? ""}
          type="search"
          name="q"
          defaultValue={filter.q ?? ""}
          placeholder="Search claims"
          aria-label="Search claims, quotes and names"
          aria-keyshortcuts="/"
          className="h-8 w-full rounded-md border border-line bg-surface pr-8 pl-3 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
        />
        {filter.q ? (
          <Link href={href({ ...filter, q: null })} scroll={false} aria-label="Clear search" className="absolute top-1/2 right-2 -translate-y-1/2 text-ink-faint hover:text-ink">
            ×
          </Link>
        ) : (
          <kbd className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border border-line px-1.5 text-[11px] text-ink-faint">/</kbd>
        )}
      </form>
    </div>
  );
}
