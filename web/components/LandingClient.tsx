"use client";

import Link from "next/link";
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
              className={`min-w-0 [grid-area:1/1] transition-[opacity,visibility] duration-200 motion-reduce:transition-none ${i === at ? "" : "invisible opacity-0"}`}
            >
              {s.node}
            </div>
          ))}
        </div>
        {n > 1 && (
          <div className="mx-auto mt-2 flex max-w-[240px] items-center gap-3 sm:max-w-none">
            <button type="button" onClick={() => go(at - 1)} aria-label={`Previous story: ${prev.title}`} className={step}>
              <span className={arrow}>{chevron("M10 3.5 5.5 8l4.5 4.5")}</span>
              <span className="hidden truncate sm:block">{prev.title}</span>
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
              <span className="hidden truncate sm:block">{next.title}</span>
              <span className={arrow}>{chevron("M6 3.5 10.5 8 6 12.5")}</span>
            </button>
          </div>
        )}
      </section>

      {/* From xl the rail fills the lead's height and scrolls past it, so it never stretches the row. */}
      <aside aria-labelledby="most-discussed" className="min-w-0 xl:relative">
        <div className="flex flex-col overflow-hidden rounded-xl border border-line bg-bg xl:absolute xl:inset-0">
          <header className="flex items-baseline justify-between gap-3 border-b border-line px-5 py-3.5">
            <h2 id="most-discussed" className="text-[15px] font-medium text-ink">Most discussed</h2>
            <span className="font-mono text-[11px] tracking-[0.06em] text-ink-faint uppercase">Claims, last 24h</span>
          </header>
          {rail.size ? (
            <ol className="min-h-0 flex-1 divide-y divide-line overflow-y-auto [counter-reset:rank]">
              {ranked.map((r) => (
                <li key={r.id} hidden={!rail.has(r.id)} className="[counter-increment:rank]">{r.node}</li>
              ))}
            </ol>
          ) : (
            <p className="flex-1 px-5 py-6 text-[14px] text-ink-soft">No other story has new claims this week.</p>
          )}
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
  const [filter, setTag] = useState<string | null>(null);
  const tag = filters.some((f) => f.id === filter) ? filter : null;
  const shown = new Set(withTag(cards, tag).map((c) => c.id));
  const chip = (on: boolean) =>
    `inline-flex h-8 shrink-0 snap-start items-center gap-1.5 rounded-full border px-3 text-[13.5px] whitespace-nowrap transition-colors ${
      on ? "border-ink bg-ink text-bg" : "border-line bg-bg text-ink-soft hover:border-ink-faint hover:text-ink"
    }`;
  const count = (on: boolean) => `tabular-nums text-[12px] ${on ? "text-bg/70" : "text-ink-faint"}`;
  return (
    <>
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:gap-5">
        {title}
        {filters.length > 0 && (
        <div
          role="group"
          aria-label="Filter stories by tag"
          className="-mx-4 flex min-w-0 snap-x gap-2 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:px-0 [&::-webkit-scrollbar]:hidden"
        >
          <button type="button" aria-pressed={!tag} onClick={() => setTag(null)} className={chip(!tag)}>
            All <span className={count(!tag)}>{cards.length}</span>
          </button>
          {filters.map((f) => (
            <button key={f.id} type="button" aria-pressed={tag === f.id} onClick={() => setTag(tag === f.id ? null : f.id)} className={chip(tag === f.id)}>
              {f.name} <span className={count(tag === f.id)}>{f.count}</span>
            </button>
          ))}
        </div>
        )}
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
const claims = (n: number) => `${n} claim${n === 1 ? "" : "s"}`;

/**
 * A story's live claims per 24 hours over the last week, as filed: straight segments between the counts, no smoothing.
 * Hovering, tapping or arrowing to a point reads out its count and exact window; each point is a button that says both.
 */
export function ActivityChart({ daily, asOf }: { daily: number[]; asOf: number }) {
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
    <figure className="min-w-0">
      <figcaption className="flex items-baseline justify-between gap-3">
        <span className="font-mono text-[11.5px] tracking-[0.06em] text-ink-soft uppercase">Activity</span>
        <span className="text-[12px] text-ink-faint tabular-nums">{week ? `${claims(week)} in 7 days` : "No claims in 7 days"}</span>
      </figcaption>
      <p className="mt-1.5 flex items-baseline gap-x-1.5 text-[12px] text-ink-soft" aria-hidden>
        <span className="text-[22px] leading-none font-medium tracking-[-0.01em] text-ink tabular-nums">{w.n}</span>
        <span>{w.n === 1 ? "claim" : "claims"}</span>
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
            aria-label="Claims per 24 hours, last 7 days"
            className="absolute inset-0"
            onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
            onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setActive(null)}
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
    </figure>
  );
}
