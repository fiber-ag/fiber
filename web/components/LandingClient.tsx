"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { activityWindows, countAxis, withTag, type TagFilter } from "@/lib/landing";

const chevron = (d: string) => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className="size-4" aria-hidden>
    <path d={d} />
  </svg>
);

type Slide = { id: string; title: string; node: ReactNode };

/**
 * The lead stories, one at a time, moved only by the reader (previous, next, or a dot), beside the most-discussed rail,
 * which leaves out the story on show. Every slide sits in one grid cell, so the panel keeps the tallest one's height and
 * nothing below it moves.
 */
export function LeadCarousel({ slides, ranked, all, show = 6 }: {
  slides: Slide[];
  ranked: { id: string; node: ReactNode }[];
  /** The link to every story, under the rail. */
  all: string;
  show?: number;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const n = slides.length;
  const at = Math.max(0, slides.findIndex((s) => s.id === selected));
  const go = (i: number) => setSelected(slides[(i + n) % n].id);
  const rail = new Set(ranked.filter((r) => r.id !== slides[at]?.id).slice(0, show).map((r) => r.id));
  const prev = slides[(at - 1 + n) % n];
  const next = slides[(at + 1) % n];
  const step = "group flex min-h-9 min-w-0 flex-1 items-center gap-2.5 text-[13.5px] text-ink-soft hover:text-ink";
  const arrow = "grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-bg transition-colors group-hover:border-ink-faint";

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
      <section aria-roledescription="carousel" aria-label="Top stories" className="min-w-0">
        <div className="mb-2 flex items-center justify-between text-sm sm:hidden">
          <a href="#most-discussed" className="font-medium text-accent">More discussions ↓</a>
          {n > 1 && <button type="button" className="rounded-lg border border-line bg-bg px-3 py-1" onClick={() => go(at + 1)} aria-label={`Next story, viewing ${at + 1} of ${n}`}>{at + 1} of {n} ›</button>}
        </div>
        <div
          className="grid touch-pan-y touch-pinch-zoom overflow-hidden rounded-xl border border-line bg-bg"
          onTouchStart={(e) => {
            const t = e.touches[0];
            touch.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
          }}
          onTouchCancel={() => { touch.current = null; }}
          onTouchEnd={(e) => {
            const start = touch.current;
            touch.current = null;
            if (!start || n < 2) return;
            const t = e.changedTouches[0];
            const dx = t.clientX - start.x;
            if (Math.abs(dx) > 48 && Math.abs(dx) > 1.5 * Math.abs(t.clientY - start.y)) go(at + (dx < 0 ? 1 : -1));
          }}
        >
          {slides.map((s, i) => (
            <div
              key={s.id}
              role="group"
              aria-roledescription="slide"
              aria-label={`${i + 1} of ${n}`}
              aria-hidden={i !== at}
              inert={i !== at}
              className={`min-w-0 [grid-area:1/1] transition-[opacity,visibility] duration-200 motion-reduce:transition-none ${i === at ? "" : "max-sm:hidden invisible opacity-0"}`}
            >
              {s.node}
            </div>
          ))}
        </div>
        {n > 1 && (
          <div className="mx-auto mt-2 hidden sm:flex max-w-[240px] items-center gap-3 sm:max-w-none">
            <button type="button" onClick={() => go(at - 1)} aria-label={`Previous story: ${prev.title}`} className={step}>
              <span className={arrow}>{chevron("M10 3.5 5.5 8l4.5 4.5")}</span>
              <span className="hidden truncate sm:block">Previous</span>
            </button>
            <div className="flex shrink-0 items-center">
              {slides.map((s, i) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => go(i)}
                  aria-label={`Story ${i + 1} of ${n}: ${s.title}`}
                  aria-current={i === at ? "true" : undefined}
                  className="grid h-8 w-6 place-items-center"
                >
                  <span className={`h-1.5 rounded-full transition-[width,background-color] duration-200 ${i === at ? "w-4 bg-accent" : "w-1.5 bg-ink-faint/45"}`} />
                </button>
              ))}
            </div>
            <button type="button" onClick={() => go(at + 1)} aria-label={`Next story: ${next.title}`} className={`${step} justify-end text-right`}>
              <span className="hidden truncate sm:block">Next</span>
              <span className={arrow}>{chevron("M6 3.5 10.5 8 6 12.5")}</span>
            </button>
          </div>
        )}
      </section>

      {/* From xl the rail fills the lead's height and scrolls past it, so it never stretches the row. */}
      <aside aria-labelledby="most-discussed" className="min-w-0 self-start">
        <div className="flex flex-col overflow-hidden rounded-xl border border-line bg-bg">
          <header className="border-b border-line px-4 py-3 text-[13px]">
            <div className="flex items-center justify-between gap-2">
              <h2 id="most-discussed" className="scroll-mt-32 text-[16px] font-medium text-ink">Other active stories</h2>
              <span className="shrink-0 rounded-md border border-line px-2 py-1 text-ink-soft">Last 24h</span>
            </div>
            <div className="mt-3 flex justify-between font-mono text-[11px] uppercase tracking-wider text-ink-soft"><span>Story</span><span>Statements ↓</span></div>
          </header>
          {rail.size ? (
            <ol className="divide-y divide-line [counter-reset:rank]">
              {ranked.map((r) => (
                <li key={r.id} hidden={!rail.has(r.id)} className="[counter-increment:rank]">{r.node}</li>
              ))}
            </ol>
          ) : (
            <p className="flex-1 px-5 py-6 text-[14px] text-ink-soft">No other stories with statements this week.</p>
          )}
          <details className="border-t border-line px-4 py-3 text-[13px] text-ink-soft">
            <summary className="cursor-pointer">How this ranks</summary>
            <p className="mt-2">Other trending stories are ordered by statements in the past 24 hours. More sources break ties, then weekly activity. A person can speak more than once.</p>
          </details>
          <Link href={all} className="border-t border-line px-5 py-3 text-[13.5px] font-medium text-accent hover:bg-surface">
            All stories
          </Link>
        </div>
      </aside>
    </div>
  );
}

/** The story grid and the tags that filter it; every tag matches a story, and All clears the filter. */
export function TagGrid({ title, filters, cards }: {
  title: ReactNode;
  filters: TagFilter[];
  cards: { id: string; tags: { id: string }[]; node: ReactNode }[];
}) {
  const filter = useSearchParams().get("tag");
  const selected = filters.find((f) => f.id === filter);
  const shown = new Set(withTag(cards, selected?.id ?? null).map((c) => c.id));
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        {title}
        <select value={selected?.id ?? ""} aria-label="Filter more stories by topic"
          className="max-w-full rounded-lg border border-line bg-bg p-2 text-sm"
          onChange={(e) => {
            const url = new URL(location.href);
            if (e.target.value) url.searchParams.set("tag", e.target.value);
            else url.searchParams.delete("tag");
            window.history.replaceState(null, "", url);
          }}>
          <option value="">All topics</option>
          {filters.map(f => <option key={f.id} value={f.id}>{f.name} ({f.count})</option>)}
        </select>
        <span role="status" className="text-sm text-ink-soft">{shown.size} of {cards.length}</span>
        {selected && <Link className="text-sm text-accent hover:underline" href={`/topics/${encodeURIComponent(selected.id)}`}>All {selected.name} discussions →</Link>}
      </div>
      <ul className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {cards.map((c) => (
          <li key={c.id} hidden={!shown.has(c.id)} className="min-w-0">{c.node}</li>
        ))}
      </ul>
    </>
  );
}

const utc = (ms: number, opts: Intl.DateTimeFormatOptions) => new Date(ms).toLocaleString("en-US", { ...opts, timeZone: "UTC" });
const day = (ms: number) => utc(ms, { month: "short", day: "numeric" });
const stamp = (ms: number) => utc(ms, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const claims = (n: number) => `${n} statement${n === 1 ? "" : "s"}`;

/**
 * A story's live claims per 24 hours over the last week, as filed: straight segments between the counts, no smoothing.
 * Hovering, tapping or arrowing to a point reads out its count and exact window; each point is a button that says both.
 */
export function ActivityChart({ storyId, daily, asOf, preview }: { storyId: string; daily: number[]; asOf: number; preview: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const windows = activityWindows(daily, asOf);
  const { top, ticks } = countAxis(daily);
  const last = windows.length - 1;
  const [active, setActive] = useState<number | null>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const on = active ?? last;
  const w = windows[on];
  const x = (i: number) => (last ? (i / last) * 100 : 50);
  const y = (n: number) => 100 - (n / top) * 100;
  const line = windows.map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.n)}`).join("");
  const half = last ? 50 / last : 50;
  const week = daily.reduce((a, b) => a + b, 0);
  const label = (i: number) => (i === last ? "Now" : day(windows[i].to));

  const move = (e: KeyboardEvent, i: number) => {
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const j = Math.min(last, Math.max(0, to));
    setActive(j);
    buttons.current[j]?.focus();
  };

  return (
    <div className="border-t border-line sm:border-t-0 sm:border-b">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center justify-between gap-2 p-4 text-left text-sm sm:hidden">
        <span>{claims(daily[last])}<span className="block text-xs text-ink-soft">Last 24 hours</span></span>
        <span className="text-center text-xs text-ink-soft">{preview}Past 7 days</span>
        <span aria-hidden>{expanded ? "⌃" : "›"}</span>
      </button>
    <figure className={`min-w-0 p-4 sm:block sm:p-5 ${expanded ? "" : "hidden"}`}>
      <figcaption className="flex items-baseline justify-between gap-3">
        <span className="font-mono text-[11.5px] tracking-[0.06em] text-ink-soft uppercase">Statements per day</span>
        <span className="text-[12px] text-ink-faint tabular-nums">{week ? `${claims(week)} in 7 days` : "No statements in 7 days"}</span>
      </figcaption>
      <p className="mt-1.5 flex items-baseline gap-x-1.5 text-[12px] text-ink-soft" aria-hidden>
        <span className="text-[22px] leading-none font-medium tracking-[-0.01em] text-ink tabular-nums">{w.n}</span>
        <span>{w.n === 1 ? "statement" : "statements"}</span>
        <span className="text-ink-faint">{on === last ? "in the last 24 hours" : `${day(w.from)} – ${day(w.to)} UTC`}</span>
      </p>
      <div className="mt-3 mr-7 ml-1.5">
        <div className="relative h-[80px] sm:h-[110px]">
          {ticks.map((t) => (
            <div key={t} className="absolute inset-x-0 border-t border-dashed border-line" style={{ top: `${y(t)}%` }}>
              <span className="absolute -right-7 w-6 -translate-y-1/2 text-right text-[11px] text-ink-faint tabular-nums">{t}</span>
            </div>
          ))}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" aria-hidden>
            <path d={`${line}L${x(last)},100L${x(0)},100Z`} fill="var(--accent)" fillOpacity={0.07} />
            <path d={line} fill="none" stroke="var(--accent)" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>
          <div className="absolute inset-y-0 w-px bg-ink-faint/35" style={{ left: `${x(on)}%` }} aria-hidden />
          {windows.map((p, i) => (
            <span
              key={i}
              aria-hidden
              className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-bg bg-accent transition-[width,height] ${i === on ? "size-3.5 ring-3 ring-accent/20" : "size-2.5"}`}
              style={{ left: `${x(i)}%`, top: `${y(p.n)}%` }}
            />
          ))}
          <div
            role="group"
            aria-label="Statements per 24 hours, last 7 days"
            className="absolute inset-0"
          >
            {windows.map((p, i) => (
              <button
                key={i}
                ref={(el) => { buttons.current[i] = el; }}
                type="button"
                tabIndex={i === on ? 0 : -1}
                aria-label={`${stamp(p.from)} to ${stamp(p.to)} UTC: ${claims(p.n)}`}
                onPointerEnter={() => setActive(i)}
                onFocus={() => setActive(i)}
                onClick={() => setActive(i)}
                onKeyDown={(e) => move(e, i)}
                className="absolute inset-y-0 rounded-md outline-none focus-visible:bg-accent/5 focus-visible:ring-1 focus-visible:ring-accent/40"
                style={{ left: `${Math.max(0, x(i) - half)}%`, width: `${Math.min(100, x(i) + half) - Math.max(0, x(i) - half)}%` }}
              />
            ))}
          </div>
        </div>
        <div className="relative mt-2 h-4 text-[11px] text-ink-faint tabular-nums" aria-hidden>
          {windows.map((_, i) => (
            <span
              key={i}
              className={`absolute top-0 whitespace-nowrap ${i % 2 ? "hidden sm:block" : ""} ${i === 0 ? "" : i === last ? "-translate-x-full" : "-translate-x-1/2"} ${i === on ? "text-ink" : ""}`}
              style={{ left: `${x(i)}%` }}
            >
              {label(i)}
            </span>
          ))}
        </div>
      </div>
      <Link className="mt-3 inline-block text-sm font-medium text-accent hover:underline"
        href={`/stories/${storyId}?tab=timeline&from=${new Date(w.from).toISOString()}&to=${new Date(w.to).toISOString()}`}>
        See statements for {stamp(w.from)} – {stamp(w.to)} UTC →
      </Link>
    </figure>
    </div>
  );
}
