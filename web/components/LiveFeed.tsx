"use client";

import { useEffect, useState } from "react";
import { ClaimItem } from "./ClaimItem";
import { dayLabel } from "@/lib/format";
import type { SignalView } from "@/lib/types";

type Props = {
  initial: SignalView[];
  /** Filter + scope params shared by the page, load-more and live endpoints. */
  query: string;
  pageSize: number;
  afterId: number;
  /** The entity whose page this feed is on, so its claims do not repeat its own name. */
  owner?: string;
};

/** Claims matching `query`, newest first: the server page plus everything the signals stream delivers after it. */
export function useLiveSignals(initial: SignalView[], query: string, afterId: number) {
  const [items, setItems] = useState(initial);
  const [fresh, setFresh] = useState<Set<number>>(new Set());

  useEffect(() => {
    const p = new URLSearchParams(query);
    p.set("after", String(afterId));
    const es = new EventSource(`/api/signals/stream?${p}`);
    es.onmessage = (ev) => {
      const s: SignalView = JSON.parse(ev.data);
      setItems((cur) => (cur.some((x) => x.id === s.id) ? cur : [s, ...cur]));
      setFresh((cur) => new Set(cur).add(s.id));
    };
    return () => es.close();
  }, [query, afterId]);

  return { items, setItems, fresh };
}

export function LiveFeed({ initial, query, pageSize, afterId, owner }: Props) {
  const { items, setItems, fresh } = useLiveSignals(initial, query, afterId);
  const [hasMore, setHasMore] = useState(initial.length === pageSize);
  const [loading, setLoading] = useState(false);

  async function loadMore() {
    const last = items.at(-1);
    if (!last) return;
    setLoading(true);
    try {
      const p = new URLSearchParams(query);
      p.set("cursor", last.cursor);
      const res = await fetch(`/api/signals?${p}`);
      const page: SignalView[] = await res.json();
      setItems((cur) => {
        const seen = new Set(cur.map((x) => x.id));
        return [...cur, ...page.filter((x) => !seen.has(x.id))];
      });
      setHasMore(page.length === pageSize);
    } finally {
      setLoading(false);
    }
  }

  if (items.length === 0) {
    return <p className="py-12 text-center text-ink-soft">Nothing matches these filters yet.</p>;
  }

  // Claims arrive newest first, so each day's run is contiguous.
  const now = Date.now();
  const days: { label: string; items: SignalView[] }[] = [];
  for (const s of items) {
    const label = dayLabel(s.at, now);
    const last = days.at(-1);
    if (last?.label === label) last.items.push(s);
    else days.push({ label, items: [s] });
  }

  return (
    <div>
      {days.map((d) => (
        <section key={d.label} aria-label={d.label}>
          <h3
            className="sticky top-[60px] z-10 border-b border-line bg-bg/95 py-2 text-[11px] font-semibold tracking-wider text-ink-faint uppercase backdrop-blur"
            suppressHydrationWarning
          >
            {d.label}
          </h3>
          <div className="divide-y divide-line">
            {d.items.map((s) => (
              <ClaimItem key={s.id} signal={s} fresh={fresh.has(s.id)} owner={owner} />
            ))}
          </div>
        </section>
      ))}
      {hasMore && (
        <button
          type="button"
          onClick={loadMore}
          disabled={loading}
          className="mt-4 w-full rounded-lg border border-line py-2.5 text-sm font-medium text-ink-soft hover:text-ink disabled:opacity-60"
        >
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
    </div>
  );
}
