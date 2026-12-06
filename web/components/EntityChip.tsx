"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import type { Peek } from "@/app/api/peek/route";
import { Avatar } from "./Avatar";

const peeks = new Map<string, Promise<Peek | null>>();
const load = (id: string) => {
  if (!peeks.has(id)) peeks.set(id, fetch(`/api/peek?id=${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  return peeks.get(id)!;
};

const KIND: Record<string, string> = { asset: "Token", org: "Organization", person: "Person", topic: "Topic" };
const usd =(n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : 8 });

function Sparkline({ points, up }: { points: number[]; up: boolean }) {
  const lo = Math.min(...points), hi = Math.max(...points), span = hi - lo || 1;
  const d = points.map((p, i) => `${((i / (points.length - 1)) * 220).toFixed(1)},${(56 - ((p - lo) / span) * 52).toFixed(1)}`).join(" ");
  return (
    <svg viewBox="0 0 220 58" className="mt-2 h-14 w-full" preserveAspectRatio="none" aria-hidden>
      <polyline points={d} fill="none" stroke={up ? "var(--bull)" : "var(--bear)"} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** A named entity as a chip with its logo; hovering it opens a peek card with, for a token, its price and 7-day line. */
export function EntityChip({ id, name, image, href, person }: { id: string; name: string; image: string | null; href: string; person: boolean }) {
  const [open, setOpen] = useState(false);
  const [peek, setPeek] = useState<Peek | null | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const show = () => {
    timer.current = setTimeout(() => {
      setOpen(true);
      load(id).then(setPeek);
    }, 180);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setOpen(false);
  };
  const m = peek?.market;
  const up = (m?.change24h ?? 0) >= 0;

  return (
    <span className="relative inline-flex" onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}>
      <Link
        href={href}
        className="inline-flex items-center gap-1.5 rounded-full border border-line bg-bg py-[3px] pr-2.5 pl-1 font-medium text-ink-soft transition-colors hover:border-accent hover:text-accent"
      >
        <Avatar name={name} image={image} person={person} className="size-[18px] text-[8px]" />
        {name}
      </Link>
      {open && (
        <span
          role="tooltip"
          className="absolute top-full left-0 z-40 mt-1.5 block w-64 rounded-xl border border-line bg-bg p-3 text-left shadow-[0_8px_28px_rgba(11,16,32,0.14)]"
        >
          <span className="flex items-center gap-2.5">
            <Avatar name={name} image={peek?.image ?? image} person={person} className="size-8 text-[11px]" />
            <span className="min-w-0">
              <span className="block truncate text-[14px] font-semibold text-ink">{name}</span>
              <span className="block truncate text-[12px] text-ink-faint">{peek?.headline ?? (peek ? KIND[peek.type] ?? peek.type : "…")}</span>
            </span>
          </span>
          {peek === undefined && <span className="mt-3 block h-14 animate-pulse rounded-md bg-sunk" />}
          {m && (
            <>
              <span className="mt-3 flex items-baseline justify-between">
                <span className="text-[18px] font-semibold text-ink tabular-nums">{usd(m.price)}</span>
                {m.change24h !== null && (
                  <span className={`text-[13px] font-semibold tabular-nums ${up ? "text-bull" : "text-bear"}`}>
                    {up ? "+" : ""}
                    {m.change24h.toFixed(2)}% 24h
                  </span>
                )}
              </span>
              {m.points.length > 1 && <Sparkline points={m.points} up={(m.points.at(-1) ?? 0) >= (m.points[0] ?? 0)} />}
              <span className="mt-1 flex justify-between text-[11px] text-ink-faint">
                <span>7 days, hourly</span>
                <span>Data: CoinGecko</span>
              </span>
            </>
          )}
          {peek && !m && <span className="mt-2 block text-[12px] text-ink-faint">No market price for this {(KIND[peek.type] ?? peek.type).toLowerCase()}.</span>}
        </span>
      )}
    </span>
  );
}
