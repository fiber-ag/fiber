"use client";

import { useEffect, useRef, useState } from "react";
import { Avatar } from "./Avatar";
import { ClaimItem } from "./ClaimItem";
import type { SignalView } from "@/lib/types";
import { LogoSpinner } from "./LogoSpinner";

type Props = {
  initial: SignalView[];
  /** Filter + scope params shared by the page, load-more and live endpoints. */
  query: string;
  pageSize: number;
  afterId: number;
  /** The entity whose page this feed is on, so its claims do not repeat its own name. */
  owner?: string;
};

/**
 * Claims matching `query`, newest first: the server page plus everything the signals stream delivers after it.
 * New claims wait in `pending` so the list never shifts under a reader; `showPending` puts them on top.
 */
function useLiveSignals(initial: SignalView[], query: string, afterId: number) {
  const [items, setItems] = useState(initial);
  const [pending, setPending] = useState<SignalView[]>([]);
  const [fresh, setFresh] = useState<Set<number>>(new Set());

  useEffect(() => {
    const p = new URLSearchParams(query);
    p.set("after", String(afterId));
    const es = new EventSource(`/api/signals/stream?${p}`);
    es.onmessage = (ev) => {
      const s: SignalView = JSON.parse(ev.data);
      setPending((cur) => (cur.some((x) => x.id === s.id) ? cur : [s, ...cur]));
    };
    return () => es.close();
  }, [query, afterId]);

  const showPending = () => {
    setItems((cur) => {
      const seen = new Set(cur.map((x) => x.id));
      return [...pending.filter((x) => !seen.has(x.id)), ...cur];
    });
    setFresh(new Set(pending.map((x) => x.id)));
    setPending([]);
  };

  return { items, setItems, pending, showPending, fresh };
}

export function LiveFeed({ initial, query, pageSize, afterId, owner }: Props) {
  const { items, setItems, pending, showPending, fresh } = useLiveSignals(initial, query, afterId);
  const [hasMore, setHasMore] = useState(initial.length === pageSize);
  const [loading, setLoading] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const last = items.at(-1)?.cursor;

  // Endless scroll: the next page loads while the reader is still a screen or so above the end.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore || loading || !last) return;
    const io = new IntersectionObserver(
      async ([e]) => {
        if (!e.isIntersecting) return;
        io.disconnect();
        setLoading(true);
        try {
          const p = new URLSearchParams(query);
          p.set("cursor", last);
          const page: SignalView[] = await (await fetch(`/api/signals?${p}`)).json();
          setItems((cur) => {
            const seen = new Set(cur.map((x) => x.id));
            return [...cur, ...page.filter((x) => !seen.has(x.id))];
          });
          setHasMore(page.length === pageSize);
        } finally {
          setLoading(false);
        }
      },
      { rootMargin: "1200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, last, query, pageSize, setItems]);

  if (items.length === 0 && pending.length === 0) {
    return <p className="py-12 text-center text-ink-soft">Nothing matches these filters yet.</p>;
  }

  return (
    <div className="relative">
      {pending.length > 0 && (
        <div className="pointer-events-none sticky top-[150px] z-20 lg:top-[100px] flex h-0 justify-center">
          <button
            type="button"
            onClick={() => {
              showPending();
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            className="pointer-events-auto mt-2 flex h-fit items-center gap-2 rounded-full bg-accent px-4 py-2 text-[14px] font-semibold text-bg shadow-lg shadow-accent/25 transition-transform hover:scale-[1.03]"
          >
            <span className="flex -space-x-2">
              {pending.slice(0, 3).map((s) => (
                <Avatar key={s.id} name={s.speaker.name} image={s.speaker.image} fallback={s.speaker.avatar} className="size-5 border-2 border-accent text-[8px]" />
              ))}
            </span>
            ↑ {pending.length} new claim{pending.length === 1 ? "" : "s"}
          </button>
        </div>
      )}
      <div className="space-y-3">
        {items.map((s) => (
          <ClaimItem key={s.id} signal={s} fresh={fresh.has(s.id)} owner={owner} />
        ))}
      </div>
      <div ref={sentinel} className="py-6 text-center text-[13px] text-ink-faint">
        {loading ? <span className="inline-flex items-center gap-2"><LogoSpinner size={20} label="" />Loading more claims…</span> : hasMore ? "" : "You're all caught up."}
      </div>
    </div>
  );
}
