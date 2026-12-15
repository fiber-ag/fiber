"use client";

import Link from "next/link";
import { Avatar } from "./Avatar";

type Topic = { id: string; name: string; image: string | null; recent: number };

/** The Memory page's topic picker: a button showing the current topic, opening a list with this week's statement counts. */
export function TopicMenu({ topics, picked }: { topics: Topic[]; picked: string | undefined }) {
  const current = topics.find((t) => t.id === picked);
  return (
    <details
      key={picked}
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
    >
      <summary
        aria-label={`Topic: ${current?.name ?? "choose"}`}
        className="flex h-10 cursor-pointer list-none items-center gap-2 rounded-lg border border-line bg-bg pr-3 pl-2 text-[14px] font-medium text-ink hover:border-accent [&::-webkit-details-marker]:hidden"
      >
        {current && <Avatar name={current.name} image={current.image} person={false} className="size-6 text-[9px]" />}
        {current?.name ?? "Choose a topic"}
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} className="ml-1 size-3 text-ink-soft" aria-hidden>
          <path d="M4 6l4 4 4-4" />
        </svg>
      </summary>
      <div className="absolute right-0 z-20 mt-1.5 w-64 overflow-hidden rounded-xl border border-line bg-bg py-1 shadow-lg max-sm:left-0">
        <p className="px-3 pt-2 pb-1 text-xs text-ink-soft">Most discussed this week</p>
        {topics.map((t) => (
          <Link
            key={t.id}
            href={`/memory?topic=${encodeURIComponent(t.id)}`}
            scroll={false}
            aria-current={t.id === picked ? "true" : undefined}
            className="flex items-center gap-2.5 px-3 py-2 text-[14px] text-ink hover:bg-surface aria-current:font-medium aria-current:text-accent"
          >
            <Avatar name={t.name} image={t.image} person={false} className="size-6 text-[9px]" />
            <span className="min-w-0 flex-1 truncate">{t.name}</span>
            <span className="text-xs font-normal text-ink-soft tabular-nums">{t.recent}</span>
          </Link>
        ))}
      </div>
    </details>
  );
}
