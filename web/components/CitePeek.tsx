"use client";

import Link from "next/link";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Peek } from "@/lib/story-tabs";

const OPEN_MS = 220;
const CLOSE_MS = 260;
const GAP = 6;
const EDGE = 8;

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const clock = (s: number) => {
  const t = Math.floor(s);
  const mm = String(Math.floor((t % 3600) / 60)).padStart(t >= 3600 ? 2 : 1, "0");
  return `${t >= 3600 ? `${Math.floor(t / 3600)}:` : ""}${mm}:${String(t % 60).padStart(2, "0")}`;
};

/**
 * A brief line whose text opens what it rests on: the original reports and recordings, with the words kept from each,
 * and the claims themselves. Hovering opens it after a beat and the pointer can move into it; a tap, click, Enter or
 * Space pins it; keyboard focus opens it too. Escape, a press outside, or focus leaving closes it. A line with nothing
 * live behind it stays plain text.
 */
export function CitePeek({ peek, children, story }: { story: string; peek: Peek | null; children: ReactNode }) {
  return peek ? <Peekable story={story} peek={peek}>{children}</Peekable> : <>{children}</>;
}

/** How the card was opened: a hover closes when the pointer leaves; a pin waits for Escape, outside, or a second press. */
type Open = "hover" | "pin" | null;

function Peekable({ peek, children, story }: { story: string; peek: Peek; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState<Open>(null);
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLSpanElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const at = useRef<{ x: number; y: number } | null>(null);
  const quiet = useRef(false);

  const after = (ms: number, fn: () => void) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(fn, ms);
  };
  const close = (refocus = false) => {
    clearTimeout(timer.current);
    setOpen(null);
    if (refocus) {
      quiet.current = true;
      trigger.current?.focus();
      quiet.current = false;
    }
  };
  const leave = () => after(CLOSE_MS, () => setOpen((o) => (o === "hover" ? null : o)));
  const toggle = () => {
    clearTimeout(timer.current);
    setOpen((o) => (o === "pin" ? null : "pin"));
  };

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(root.current?.contains(document.activeElement) ?? false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  // Placed against the line of text under the pointer (the first line from the keyboard), below it when it fits, else
  // above, kept inside the viewport and scrolling inside itself when taller than the room left. The top layer keeps it
  // clear of every clipping or stacking ancestor.
  useLayoutEffect(() => {
    const el = card.current;
    const t = trigger.current;
    if (!open || !el || !t) return;
    if ("showPopover" in el && !el.matches(":popover-open")) el.showPopover();
    const place = () => {
      if (window.innerWidth < 640) {
        Object.assign(el.style, { top: "auto", bottom: "0", left: "0", maxHeight: "72dvh" });
        return;
      }
      const rects = [...t.getClientRects()];
      const p = at.current;
      const line = (p && rects.find((r) => p.y >= r.top - 2 && p.y <= r.bottom + 2)) || rects[0] || t.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = window.innerHeight;
      const below = vh - line.bottom - GAP - EDGE;
      const above = line.top - GAP - EDGE;
      const up = below < Math.min(el.scrollHeight, 280) && above > below;
      el.style.maxHeight = `${Math.max(up ? above : below, 160)}px`;
      el.style.left = `${Math.min(Math.max((p?.x ?? line.left) - 24, EDGE), vw - el.offsetWidth - EDGE)}px`;
      el.style.top = up ? "auto" : `${line.bottom + GAP}px`;
      el.style.bottom = up ? `${vh - line.top + GAP}px` : "auto";
    };
    place();
    window.addEventListener("scroll", place, { capture: true, passive: true });
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, { capture: true });
      window.removeEventListener("resize", place);
    };
  }, [open]);

  return (
    <span
      ref={root}
      onBlur={(e) => {
        if (!root.current?.contains(e.relatedTarget as Node | null)) close();
      }}
    >
      <span
        ref={trigger}
        role="button"
        tabIndex={0}
        aria-expanded={!!open}
        aria-controls={open ? id : undefined}
        aria-haspopup="dialog"
        className="cursor-pointer rounded-[2px] underline decoration-ink-faint/50 decoration-dotted decoration-1 underline-offset-[5px] transition-[text-decoration-color] hover:decoration-ink-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent aria-expanded:decoration-accent"
        onPointerEnter={(e) => {
          if (e.pointerType === "touch") return;
          at.current = { x: e.clientX, y: e.clientY };
          if (open) clearTimeout(timer.current);
          else after(OPEN_MS, () => setOpen((o) => o ?? "hover"));
        }}
        onPointerMove={(e) => {
          if (e.pointerType !== "touch" && !open) at.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerLeave={(e) => {
          if (e.pointerType !== "touch") leave();
        }}
        onClick={(e) => {
          // A drag to select the words is not a press.
          if (window.getSelection()?.toString()) return;
          at.current = { x: e.clientX, y: e.clientY };
          toggle();
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          at.current = null;
          toggle();
        }}
        onFocus={(e) => {
          if (quiet.current || open || !e.currentTarget.matches(":focus-visible")) return;
          at.current = null;
          clearTimeout(timer.current);
          setOpen("pin");
        }}
      >
        {children}
        <span className="ml-1.5 inline-block rounded-md bg-accent-chip px-1.5 py-0.5 text-xs font-medium whitespace-nowrap text-accent">
          {peek.sources.length ? `${peek.sources.length} source${peek.sources.length === 1 ? "" : "s"}` : "Details"}
        </span>
      </span>
      {open && (
        <span
          ref={card}
          id={id}
          popover="manual"
          role="dialog"
          aria-label="Where this comes from"
          tabIndex={-1}
          onPointerEnter={() => clearTimeout(timer.current)}
          onPointerLeave={(e) => {
            if (e.pointerType !== "touch") leave();
          }}
          className="fixed inset-auto z-50 m-0 block w-full sm:w-[380px] overflow-y-auto overscroll-contain rounded-t-xl sm:rounded-lg border border-line bg-bg p-0 text-left text-[13px] leading-snug font-normal text-ink-soft shadow-[0_6px_24px_rgba(29,40,39,0.12)] outline-none"
        >
          <span className="sticky top-0 flex items-center justify-between gap-3 border-b border-line bg-bg px-4 py-1 font-medium text-ink">
            Where this comes from
            <button type="button" className="min-h-10 cursor-pointer px-1 text-accent hover:underline" onClick={() => close(true)}>Close ×</button>
          </span>
          <span className="line-clamp-3 px-4 pt-3 text-[14px] text-ink sm:hidden">{children}</span>
          {peek.sources.length > 0 && (
            <span role="list" className="block divide-y divide-line">
              {peek.sources.map((s) => (
                <span role="listitem" key={s.url} className="block px-4 py-3">
                  <span className="block text-[12px] text-ink-faint">
                    {s.name} · {day(s.at)}
                    {s.offset !== null && ` · at ${clock(s.offset)}`}
                    {s.relayed && " · relays an earlier report"}
                  </span>
                  <a href={s.url} target="_blank" rel="noreferrer" className="mt-0.5 block text-[14px] leading-snug font-medium text-ink hover:text-accent hover:underline">
                    {s.title || s.name}
                    <span aria-hidden className="ml-1 text-ink-faint">↗</span>
                  </a>
                  {s.quote && <span className="mt-1.5 line-clamp-3 border-l border-line pl-2.5 leading-relaxed">“{s.quote}”</span>}
                </span>
              ))}
            </span>
          )}
          <span className={`block bg-surface/60 px-4 py-2.5 ${peek.sources.length ? "border-t border-line" : ""}`}>
            {peek.claims.map((c) => (
              <Link key={c.id} href={`/claims/${c.id}?story=${story}`} title={c.statement} className="block truncate py-0.5 text-[12.5px] text-accent hover:underline">
                {c.statement}
              </Link>
            ))}
          </span>
        </span>
      )}
    </span>
  );
}
