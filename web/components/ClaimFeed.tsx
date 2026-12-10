"use client";

import { useEffect, useRef, useState } from "react";
import { ClaimCard } from "./ClaimCard";
import type { ClaimView } from "@/lib/claims";

/** Resolved claims for `query`, newest first; the next page loads from /api/claims as the reader nears the end. */
export function ClaimFeed({ initial, cursor, query }: { initial: ClaimView[]; cursor: string | null; query: string }) {
  const [items, setItems] = useState(initial);
  const [next, setNext] = useState(cursor);
  const [loading, setLoading] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || !next || loading) return;
    const io = new IntersectionObserver(
      async ([e]) => {
        if (!e.isIntersecting) return;
        io.disconnect();
        setLoading(true);
        try {
          const p = new URLSearchParams(query);
          p.set("cursor", next);
          const page: { claims: ClaimView[]; next_cursor: string | null } = await (await fetch(`/api/claims?${p}`)).json();
          setItems((cur) => {
            const seen = new Set(cur.map((x) => x.id));
            return [...cur, ...page.claims.filter((x) => !seen.has(x.id))];
          });
          setNext(page.next_cursor);
        } finally {
          setLoading(false);
        }
      },
      { rootMargin: "1200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [next, loading, query]);

  if (!items.length) return <p className="py-12 text-center text-ink-soft">Nothing matches these filters yet.</p>;

  return (
    <div>
      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg px-5">
        {items.map((c) => (
          <ClaimCard key={c.id} claim={c} />
        ))}
      </div>
      <div ref={sentinel} className="py-6 text-center text-[13px] text-ink-faint">
        {loading ? "Loading more claims…" : next ? "" : "You're all caught up."}
      </div>
    </div>
  );
}
