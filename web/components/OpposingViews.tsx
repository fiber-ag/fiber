"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Avatar } from "./Avatar";

type Slide = {
  href: string;
  topic: string;
  speakers: { id: string; name: string; image: string | null }[];
};

const ROTATION_MS = 8000;

export function OpposingViews({ slides, startedAt, compact = false }: { slides: Slide[]; startedAt: number; compact?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(() => Math.floor(startedAt / ROTATION_MS) % slides.length);
  const [visible, setVisible] = useState(false);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const count = slides.length;
  const slide = slides[index % count];

  useEffect(() => {
    if (count < 2) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, [count]);

  useEffect(() => {
    if (count < 2 || !visible || paused || hovered || focused) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setIndex(i => (i + 1) % count);
    }, ROTATION_MS);
    return () => window.clearInterval(timer);
  }, [count, visible, paused, hovered, focused]);

  return (
    <div ref={root} role="region" aria-label="Opposing views"
      className={compact ? "flex min-w-0 items-center gap-1 pl-2 lg:hidden" : "relative rounded-[18px] bg-[#eef1ff] text-[#222953] hover:bg-[#e4e9ff]"}>
      <Link href={slide.href} prefetch={false}
        onPointerEnter={e => setHovered(e.pointerType === "mouse")} onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        className={compact ? "truncate text-sm font-medium text-accent" : "group block rounded-[18px] p-6"}>
        {compact ? `Compare ${slide.topic} ↗` : (
          <>
            <p className="pr-16 font-mono text-xs font-semibold tracking-widest text-[#475bd3] uppercase">Opposing views</p>
            <h2 className="my-3 text-xl leading-tight font-semibold tracking-tight">What’s next for {slide.topic}?</h2>
            <div className="flex items-center text-sm">
              {slide.speakers.map(person => (
                <Avatar key={person.id} {...person} className="-mr-2 size-10 border-2 border-white text-xs" />
              ))}
              <span className="ml-5">{slide.speakers.map(person => person.name).join(" and ")}</span>
            </div>
            <div className="mt-4 text-sm font-semibold text-[#4054db] group-hover:underline">Compare views ↗</div>
          </>
        )}
      </Link>
      {count > 1 && (
        <div className={`flex shrink-0 text-accent ${compact ? "" : "absolute top-4 right-4"}`}>
          <button type="button" aria-label={paused ? "Resume rotation" : "Pause rotation"} onClick={() => setPaused(!paused)}
            className="grid size-8 cursor-pointer place-items-center rounded-full hover:bg-black/5">
            <svg aria-hidden viewBox="0 0 16 16" className="size-3.5 fill-current">
              <path d={paused ? "M4 2l10 6-10 6z" : "M4 2h3v12H4zm5 0h3v12H9z"} />
            </svg>
          </button>
          <button type="button" aria-label="Next comparison" onClick={() => setIndex(i => (i + 1) % count)}
            className="grid size-8 cursor-pointer place-items-center rounded-full hover:bg-black/5">
            <svg aria-hidden viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M6 3l5 5-5 5" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
