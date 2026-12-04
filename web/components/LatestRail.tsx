"use client";

import Link from "next/link";
import { useLiveSignals } from "./LiveFeed";
import { formatAgo } from "@/lib/format";
import type { SignalView } from "@/lib/types";

/** The newest claims as they arrive, CNBC's "Latest news" rail: a time, a dot for the claim type, a headline. */
export function LatestRail({ initial, afterId }: { initial: SignalView[]; afterId: number }) {
  const { items, fresh } = useLiveSignals(initial, "", afterId);
  return (
    <section className="border-t-2 border-accent pt-3" aria-label="Latest">
      <h2 className="flex items-center gap-2 text-[12px] font-bold tracking-wider text-ink uppercase">
        <span className="relative flex size-2">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-live opacity-60" />
          <span className="relative inline-flex size-2 rounded-full bg-live" />
        </span>
        Latest
      </h2>
      <ol className="mt-2 max-h-[640px] divide-y divide-line overflow-y-auto pr-1">
        {items.slice(0, 30).map((s) => (
          <li key={s.id} className={`py-3 ${fresh.has(s.id) ? "flash" : ""}`}>
            <p className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-ink-faint uppercase">
              <span className="size-1.5 rounded-full" style={{ background: `var(--kind-${s.kind})` }} />
              <span suppressHydrationWarning>{formatAgo(s.at, Date.now())}</span>
            </p>
            <Link href={`/signals/${s.id}`} className="mt-1 block text-[14px] leading-snug font-medium text-ink hover:text-accent">
              {s.statement}
            </Link>
          </li>
        ))}
      </ol>
      <Link href="/claims" className="mt-2 inline-block text-[12px] font-medium text-accent hover:underline">
        All claims →
      </Link>
    </section>
  );
}
