"use client";

import { useEffect, useState } from "react";
import { SignalCard } from "./SignalCard";
import type { SignalView } from "@/lib/types";

type Props = {
  initial: SignalView[];
  /** Filter + scope params shared by the page, load-more and live endpoints. */
  query: string;
  pageSize: number;
  afterId: number;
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

export function LiveFeed({ initial, query, pageSize, afterId }: Props) {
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
    return <p className="rounded-xl border border-line bg-surface p-8 text-center text-ink-soft">Nothing matches these filters yet.</p>;
  }

  return (
    <div className="space-y-3">
      {items.map((s) => (
        <SignalCard key={s.id} signal={s} fresh={fresh.has(s.id)} />
      ))}
      {hasMore && (
        <button
          type="button"
          onClick={loadMore}
          disabled={loading}
          className="w-full rounded-xl border border-line bg-surface py-3 text-sm font-medium text-ink-soft hover:text-ink disabled:opacity-60"
        >
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
    </div>
  );
}
