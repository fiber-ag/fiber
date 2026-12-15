"use client";

import { Fragment, Suspense, startTransition, useEffect, useRef, useState, type ReactNode } from "react";
import { LogoSpinner } from "./LogoSpinner";

export function ScrollTrigger({ onVisible }: { onVisible: () => void }) {
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      onVisible();
    }, { rootMargin: "900px 0px" });
    observer.observe(target.current!);
    return () => observer.disconnect();
  }, [onVisible]);
  return <div ref={target} className="col-span-full h-px" aria-hidden />;
}

type Row = { id: string; content: ReactNode };
type Batch = { rows: Row[]; next: string | null };

export function InfiniteList({ initialIds, cursor, loadAction }: {
  initialIds: string[];
  cursor: string;
  loadAction: (cursor: string) => Promise<Batch>;
}) {
  const [batch, setBatch] = useState<Batch>({ rows: [], next: cursor });
  const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");
  const pending = useRef(false);

  async function load() {
    if (!batch.next || pending.current) return;
    pending.current = true;
    setStatus("loading");
    try {
      const { rows, next } = await loadAction(batch.next);
      const seen = new Set([...initialIds, ...batch.rows.map(row => row.id)]);
      const added = rows.filter(row => {
        if (seen.has(row.id)) return false;
        seen.add(row.id);
        return true;
      });
      // Rows from a server action can suspend while their components' code loads. As a transition the list keeps
      // showing what it has until they are ready; an update made after an await is not in one unless wrapped here.
      startTransition(() => {
        setBatch({ rows: [...batch.rows, ...added], next: next === batch.next ? null : next });
        setStatus("idle");
      });
    } catch {
      setStatus("failed");
    } finally {
      pending.current = false;
    }
  }

  return (
    <>
      {/* Its own boundary: a row that suspends must never fall back to the route's loading screen, which replaced the
          whole page and reset the scroll on production. */}
      <Suspense fallback={null}>
        {batch.rows.map(row => <Fragment key={row.id}>{row.content}</Fragment>)}
      </Suspense>
      {batch.next && status === "idle" && <ScrollTrigger onVisible={load} />}
      <div role="status" className="col-span-full text-center text-sm text-ink-soft">
        {status === "loading" && <p className="flex items-center justify-center gap-2 py-4"><LogoSpinner size={20} label="" />Loading…</p>}
        {status === "failed" && <button onClick={load} className="py-4 text-accent hover:underline">Couldn’t load more. Retry</button>}
      </div>
    </>
  );
}
