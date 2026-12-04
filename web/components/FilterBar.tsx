"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { KIND_CHIPS, SOURCE_CHIPS, filterParams, type Filter } from "@/lib/filters";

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

function Toggle({ on, onChange, children }: { on: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm font-medium text-ink-soft select-none">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} className="size-4 accent-[var(--accent)]" />
      {children}
    </label>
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

  return (
    <div className="space-y-3">
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          go({ ...filter, q: search.current?.value.trim() || null });
        }}
        className="flex items-center gap-2"
      >
        <div className="relative min-w-0 flex-1">
          <input
            ref={search}
            key={filter.q ?? ""}
            type="search"
            name="q"
            defaultValue={filter.q ?? ""}
            placeholder="Search claims, quotes, names"
            aria-label="Search claims, quotes and names"
            aria-keyshortcuts="/"
            className="h-9 w-full rounded-lg border border-line bg-surface pr-9 pl-3 text-sm text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
          />
          <kbd className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 rounded border border-line px-1.5 text-[11px] text-ink-faint">/</kbd>
        </div>
        <button type="submit" className="h-9 shrink-0 rounded-lg border border-line bg-surface px-3 text-sm font-medium text-ink-soft hover:text-ink">
          Search
        </button>
        {filter.q && (
          <Link href={href({ ...filter, q: null })} scroll={false} className="shrink-0 text-sm text-ink-faint hover:text-ink">
            Clear
          </Link>
        )}
      </form>

      <div className="flex flex-wrap items-center gap-2">
        {KIND_CHIPS.map((c) => (
          <Chip key={c.label} href={href({ ...filter, kind: c.kind })} on={filter.kind === c.kind}>
            {c.label}
          </Chip>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-ink-faint">Source</span>
        {SOURCE_CHIPS.map((c) => (
          <Chip key={c.label} small href={href({ ...filter, source: c.source })} on={filter.source === c.source}>
            {c.label}
          </Chip>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <Toggle on={filter.major} onChange={(major) => go({ ...filter, major })}>
          Major only
        </Toggle>
        <Toggle on={filter.unlabelled} onChange={(unlabelled) => go({ ...filter, unlabelled })}>
          Unlabelled only
        </Toggle>
        <Toggle on={filter.all} onChange={(all) => go({ ...filter, all })}>
          Include unverified and duplicates
        </Toggle>
      </div>
    </div>
  );
}
