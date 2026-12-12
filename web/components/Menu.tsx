"use client";

import Link from "next/link";
import type { TabLink } from "./Page";

/** A plain dropdown of links, so a filter works without script; it closes when the choice changes the page. */
export function Menu({ items, label }: { items: TabLink[]; label: string }) {
  const current = items.find((i) => i.on) ?? items[0];
  return (
    <details
      key={current.href}
      name="feed-filter"
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary
        aria-label={`${label}: ${current.label}`}
        className="flex cursor-pointer list-none items-center gap-2 py-2 text-[16px] text-ink-soft hover:text-ink [&::-webkit-details-marker]:hidden"
      >
        {current.label}
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} className="size-[12px]" aria-hidden>
          <path d="M4 6l4 4 4-4" />
        </svg>
      </summary>
      <div className="absolute right-0 z-20 mt-1 min-w-[180px] overflow-hidden rounded-[10px] border border-line bg-bg py-1">
        {items.map((i) => (
          <Link
            key={i.href}
            href={i.href}
            scroll={false}
            aria-current={i.on ? "true" : undefined}
            className={`block px-4 py-2 text-[14.5px] hover:bg-surface ${i.on ? "font-semibold text-accent" : "text-ink"}`}
          >
            {i.label}
          </Link>
        ))}
      </div>
    </details>
  );
}
