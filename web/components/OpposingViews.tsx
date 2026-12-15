"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { Avatar } from "./Avatar";

type Side = { name: string; image: string | null; excerpt: string };
type Comparison = { href: string; topic: string; bullish: Side; bearish: Side };

export function OpposingViews({ pairs }: { pairs: Comparison[] }) {
  const track = useRef<HTMLDivElement>(null);
  const trackId = useId();
  const [position, setPosition] = useState({ index: 0, end: true });

  useEffect(() => {
    const node = track.current;
    if (!node) return;
    const update = () => {
      const card = node.firstElementChild as HTMLElement | null;
      const step = card ? card.getBoundingClientRect().width + 16 : 1;
      setPosition({ index: Math.round(node.scrollLeft / step), end: node.scrollLeft + node.clientWidth >= node.scrollWidth - 2 });
    };
    update();
    node.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => {
      node.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [pairs.length]);

  function move(direction: number) {
    const node = track.current;
    const card = node?.firstElementChild as HTMLElement | null;
    if (!node || !card) return;
    node.scrollBy({
      left: direction * (card.getBoundingClientRect().width + 16),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }

  return (
    <section aria-labelledby={`${trackId}-heading`} className="min-w-0">
      <div className="mb-4 flex items-end justify-between gap-4">
        <div>
          <h1 id={`${trackId}-heading`} className="text-[28px] leading-tight font-semibold tracking-[-0.035em] sm:text-[32px]">Opposing Views</h1>
        </div>
        {pairs.length > 1 && (
          <div className="flex shrink-0 gap-2">
            {[-1, 1].map(direction => (
              <button key={direction} type="button" aria-controls={trackId}
                aria-label={direction < 0 ? "Previous comparison" : "Next comparison"}
                disabled={direction < 0 ? position.index === 0 : position.end}
                onClick={() => move(direction)}
                className="grid size-9 cursor-pointer place-items-center rounded-full border border-[#dce0f2] bg-white text-[#5360a9] transition-colors hover:bg-[#eef0ff] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-30">
                <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.7">
                  <path d={direction < 0 ? "M12 4l-6 6 6 6" : "M8 4l6 6-6 6"} />
                </svg>
              </button>
            ))}
          </div>
        )}
      </div>
      <div id={trackId} ref={track} tabIndex={0} role="region" aria-label="Comparisons. Use left and right arrow keys to browse."
        onKeyDown={event => {
          if (event.target !== event.currentTarget || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }}
        className="flex snap-x snap-mandatory gap-4 overflow-x-auto overscroll-x-contain rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent [scrollbar-width:none]">
        {pairs.map(pair => (
          <article key={pair.href} className="relative flex min-w-0 basis-[88%] shrink-0 snap-start flex-col rounded-2xl border border-[#e0e3f4] bg-[#f1f2fc] p-4 sm:basis-[calc((100%-16px)/2)] lg:basis-[calc((100%-32px)/3)] sm:p-5">
            <h2 className="mb-3 truncate text-lg font-semibold tracking-tight text-[#333d77]">{pair.topic}</h2>
            <div className="flex-1 space-y-3">
              {([['Bullish', pair.bullish], ['Bearish', pair.bearish]] as const).map(([stance, post]) => (
                <div key={stance} className="flex gap-2.5">
                  <Avatar name={post.name} image={post.image} className="size-8 text-[11px] ring-2 ring-white" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="truncate text-[13px] font-semibold text-[#29304d]">{post.name}</span>
                      <span className={`text-[10px] font-semibold uppercase tracking-wide ${stance === 'Bullish' ? 'text-[#407461]' : 'text-[#963e50]'}`}>{stance}</span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[13px] leading-[1.5] text-[#515975]">
                      {post.excerpt}
                    </p>
                  </div>
                </div>
              ))}
            </div>
            <Link href={pair.href} prefetch={false}
              aria-label={`Compare opposing views on ${pair.topic}`}
              className="mt-4 flex items-center justify-between border-t border-[#dce0f1] pt-3 text-xs font-semibold text-[#4054db] after:absolute after:inset-0 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
              Compare views <span aria-hidden="true">↗</span>
            </Link>
          </article>
        ))}
      </div>
      {!pairs.length && <p className="rounded-2xl border border-[#e0e3f4] bg-[#f1f2fc] p-6 text-sm text-ink-soft">No opposing views yet.</p>}
      <p className="sr-only" aria-live="polite">{pairs.length ? `Comparison ${position.index + 1} of ${pairs.length}` : "No comparisons"}</p>
    </section>
  );
}
