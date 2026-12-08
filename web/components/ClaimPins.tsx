"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { IChartApi, ISeriesApi, UTCTimestamp } from "lightweight-charts";
import { Avatar } from "./Avatar";
import type { Bar } from "./PriceChart";
import { KIND_LABEL, formatAgo } from "@/lib/format";
import { groupByBar, placeCallouts } from "@/lib/terminal";
import type { SignalView } from "@/lib/types";

type Props = {
  api: { chart: IChartApi; price: ISeriesApi<"Area"> };
  bars: Bar[];
  last: Bar;
  barMs: number;
  claims: SignalView[];
  selected: number | null;
  onSelect: (id: number) => void;
  sinceAt: (iso: string) => number | null;
};

/** Which pin's popover is open and which claim in it (null shows the list). Hover previews; a click pins it open. */
type Open = { time: number; id: number | null; pinned: boolean };

const POPOVER_W = 300;
const PIN_GAP = 30;
const HOVER_CLOSE_MS = 150;
const BORDER: Record<string, string> = { bullish: "border-bull", bearish: "border-bear" };
const TONE: Record<string, string> = { bullish: "text-bull", bearish: "text-bear" };
const CALLOUT = { w: 216, h: 64 };
/** Header row above the plot, kept free of callouts. */
const HEADER_H = 40;

export function ClaimPins({ api, bars, last, barMs, claims, selected, onSelect, sinceAt }: Props) {
  const [open, setOpen] = useState<Open | null>(null);
  const pop = useRef<HTMLDivElement>(null);
  const closer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const keep = () => clearTimeout(closer.current);
  const leave = () => {
    keep();
    closer.current = setTimeout(() => setOpen((o) => (o?.pinned ? o : null)), HOVER_CLOSE_MS);
  };
  useEffect(() => keep, []);
  const groups = useMemo(() => groupByBar(claims, barMs), [claims, barMs]);
  const byTime = useMemo(() => new Map(bars.map((b) => [b.time as number, b])), [bars]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!pop.current?.contains(t) && !t.closest("[data-pin]")) setOpen(null);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const ts = api.chart.timeScale();
  const plotW = ts.width();
  const boxH = api.chart.chartElement().clientHeight;
  const placed = groups.flatMap((g) => {
    // A claim newer than the loaded history sits on the live bar.
    const bar = byTime.get(g.time) ?? (g.time > (last.time as number) ? last : undefined);
    if (!bar) return [];
    const x = ts.timeToCoordinate(bar.time as UTCTimestamp);
    // On the area line, which plots closes.
    const y = api.price.priceToCoordinate(bar.close);
    if (x === null || y === null || x < 0 || x > plotW) return [];
    return [{ ...g, x: x as number, y: y as number }];
  });
  // Pins closer than an avatar's width would overlap; zoomed out, neighbouring bars share one pin.
  const pins: typeof placed = [];
  for (const p of placed) {
    const prev = pins.at(-1);
    if (prev && p.x - prev.x < PIN_GAP) {
      pins[pins.length - 1] = {
        time: prev.time,
        claims: [...p.claims, ...prev.claims].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
        x: (prev.x + p.x) / 2,
        y: Math.min(prev.y, p.y),
      };
    } else pins.push(p);
  }

  // Callouts go to major claims first, then the newest; the rest stay avatar pins.
  const rank = pins
    .map((p, i) => ({ i, major: p.claims.some((c) => c.major), at: Date.parse(p.claims[0].at) }))
    .sort((a, b) => Number(b.major) - Number(a.major) || b.at - a.at)
    .map((r) => r.i);
  const line = lineSamples(api, bars, plotW);
  const area = { x: 4, y: HEADER_H, w: plotW - 8, h: boxH - ts.height() - HEADER_H - 4 };
  const boxes = placeCallouts(
    rank.map((i) => pins[i]),
    [...line, ...pins],
    area,
    CALLOUT,
  );
  const callout = new Map(rank.map((i, k) => [i, boxes[k]]));

  const openPin = pins.find((p) => p.time === open?.time);
  const claim = openPin && open?.id != null ? openPin.claims.find((c) => c.id === open.id) : undefined;

  const trigger = (p: (typeof pins)[number]) => {
    const single = p.claims.length === 1 ? p.claims[0].id : null;
    return {
      "data-pin": true,
      onPointerEnter: () => {
        keep();
        if (!open?.pinned) setOpen({ time: p.time, id: single, pinned: false });
      },
      onPointerLeave: leave,
      onClick: () => {
        keep();
        setOpen(open?.pinned && open.time === p.time ? null : { time: p.time, id: single, pinned: true });
        if (single !== null) onSelect(single);
      },
    };
  };

  return (
    <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {pins.map((p, i) => {
        const top = p.claims[0];
        const on = p.claims.some((c) => c.id === selected) || p.time === open?.time;
        const b = callout.get(i);
        const more = p.claims.length - 1;
        if (b) {
          return (
            <button
              key={p.time}
              type="button"
              {...trigger(p)}
              aria-label={more ? `${p.claims.length} claims` : `Claim: ${top.statement}`}
              style={{ left: b.x, top: b.y, width: b.w, height: b.h }}
              className={`pointer-events-auto absolute flex gap-2 overflow-hidden rounded-lg border bg-bg/95 px-2 py-1.5 text-left shadow-sm transition-shadow hover:z-20 hover:shadow-md ${
                on ? "z-10 border-accent" : "border-line"
              }`}
            >
              <Avatar name={top.speaker.name} image={top.speaker.image} fallback={top.speaker.avatar} className="size-6 shrink-0 text-[9px]" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-1.5 text-[10px] leading-tight">
                  <span className={`shrink-0 font-semibold tracking-wider uppercase ${TONE[top.polarity] ?? "text-ink-faint"}`}>{KIND_LABEL[top.kind]}</span>
                  {/* Nobody named: the name line is the subject, which this chart already is, so credit the outlet. */}
                  <span className="truncate font-semibold text-ink">{top.speaker.said ? top.speaker.name : top.source.name}</span>
                  {more > 0 && <span className="ml-auto shrink-0 text-ink-faint">+{more}</span>}
                </span>
                <span className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-ink-soft">{top.statement}</span>
              </span>
            </button>
          );
        }
        return (
          <button
            key={p.time}
            type="button"
            {...trigger(p)}
            aria-label={more ? `${p.claims.length} claims` : `Claim: ${top.statement}`}
            style={{ left: p.x, top: Math.max(4, p.y - 8) }}
            className={`pointer-events-auto absolute size-7 -translate-x-1/2 -translate-y-full rounded-full border-2 bg-bg shadow-md shadow-black/20 transition-transform hover:z-20 hover:scale-110 ${
              on ? "z-10 border-accent" : (BORDER[top.polarity] ?? "border-line")
            }`}
          >
            <Avatar name={top.speaker.name} image={top.speaker.image} fallback={top.speaker.avatar} className="size-full text-[10px]" />
            {more > 0 && (
              <span className="absolute -right-1.5 -bottom-1 grid size-4 place-items-center rounded-full border border-bg bg-ink text-[10px] font-semibold text-bg tabular-nums">
                {p.claims.length}
              </span>
            )}
          </button>
        );
      })}

      {openPin && (
        <div
          ref={pop}
          onPointerEnter={keep}
          onPointerLeave={leave}
          role="dialog"
          aria-label={claim ? "Claim" : `${openPin.claims.length} claims`}
          style={{
            width: POPOVER_W,
            left: Math.min(Math.max(8, openPin.x - POPOVER_W / 2), plotW - POPOVER_W - 8),
            // Open below a pin in the upper half of the chart, above it (clear of the 28px avatar) in the lower half.
            ...(openPin.y < boxH / 2 ? { top: openPin.y + 12 } : { bottom: boxH - openPin.y + 48 }),
          }}
          className="pointer-events-auto absolute max-h-[70%] overflow-y-auto rounded-xl border border-line bg-surface shadow-2xl shadow-black/40"
        >
          {claim ? (
            <ClaimDetail
              claim={claim}
              since={sinceAt(claim.at)}
              back={openPin.claims.length > 1 ? () => setOpen({ time: openPin.time, id: null, pinned: true }) : null}
              count={openPin.claims.length}
            />
          ) : (
            <>
              <p className="border-b border-line px-3 py-2.5 text-[13px] font-semibold">{openPin.claims.length} claims</p>
              <ul className="divide-y divide-line">
                {openPin.claims.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setOpen({ time: openPin.time, id: c.id, pinned: true });
                        onSelect(c.id);
                      }}
                      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-sunk"
                    >
                      <Avatar name={c.speaker.name} image={c.speaker.image} fallback={c.speaker.avatar} className="size-8 text-[11px]" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2 text-[12px] text-ink-faint">
                          <span className="truncate">{c.speaker.name}</span>
                          <span className="ml-auto shrink-0" suppressHydrationWarning>
                            {formatAgo(c.at, Date.now())}
                          </span>
                        </span>
                        <span className="block truncate text-[13px] text-ink">{c.statement}</span>
                      </span>
                      <span className="text-ink-faint" aria-hidden="true">
                        ›
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ClaimDetail({ claim, since, back, count }: { claim: SignalView; since: number | null; back: (() => void) | null; count: number }) {
  const s = claim;
  return (
    <div>
      {back && (
        <button
          type="button"
          onClick={back}
          className="flex w-full items-center gap-1.5 border-b border-line px-3 py-2 text-left text-[13px] text-ink-soft hover:text-ink"
        >
          ‹ Back to {count} claims
        </button>
      )}
      <div className="space-y-3 p-3">
        <div className="flex items-center gap-2.5">
          <Avatar name={s.speaker.name} image={s.speaker.image} fallback={s.speaker.avatar} className="size-9 text-[12px]" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[14px] font-semibold">{s.speaker.name}</p>
            <p className="truncate text-[12px] text-ink-faint">{s.speaker.detail}</p>
          </div>
          <span className="shrink-0 self-start text-[12px] text-ink-faint" suppressHydrationWarning>
            {formatAgo(s.at, Date.now())}
          </span>
        </div>
        <p className="text-[14px] leading-snug text-ink">{s.statement}</p>
        {s.quote && s.quote !== s.statement && (
          <blockquote className="line-clamp-4 border-l-2 border-line pl-2.5 text-[13px] leading-snug text-ink-soft">“{s.quote}”</blockquote>
        )}
        <p className="text-[12px] text-ink-faint">{s.source.name}</p>
        {since !== null && (
          <p className="rounded-md bg-sunk px-2.5 py-1.5 text-[12px] text-ink-soft">
            <span className={`font-semibold tabular-nums ${since > 0 ? "text-bull" : since < 0 ? "text-bear" : ""}`}>
              {since > 0 ? "+" : ""}
              {since.toFixed(2)}%
            </span>{" "}
            since this claim, to the live price
          </p>
        )}
        <div className="flex gap-2">
          <Link href={`/signals/${s.id}`} className="flex-1 rounded-md bg-sunk py-1.5 text-center text-[13px] font-medium hover:bg-line">
            Open claim
          </Link>
          <a href={s.url} target="_blank" rel="noreferrer" className="flex-1 rounded-md bg-sunk py-1.5 text-center text-[13px] font-medium hover:bg-line">
            Source ↗
          </a>
        </div>
      </div>
    </div>
  );
}

/** The price line as on-screen points every few pixels, so callouts can keep off it. */
function lineSamples(api: Props["api"], bars: Bar[], plotW: number) {
  const pts: { x: number; y: number }[] = [];
  let prev: { x: number; y: number } | null = null;
  for (const b of bars) {
    const x = api.chart.timeScale().timeToCoordinate(b.time);
    const y = api.price.priceToCoordinate(b.close);
    if (x === null || y === null || x < -50 || x > plotW + 50) continue;
    const at = { x: x as number, y: y as number };
    if (prev) {
      const steps = Math.ceil(Math.hypot(at.x - prev.x, at.y - prev.y) / 4);
      for (let k = 1; k < steps; k++) pts.push({ x: prev.x + ((at.x - prev.x) * k) / steps, y: prev.y + ((at.y - prev.y) * k) / steps });
    }
    pts.push(at);
    prev = at;
  }
  return pts;
}
