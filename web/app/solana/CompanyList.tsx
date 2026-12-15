"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Avatar } from "@/components/Avatar";
import { ScrollTrigger } from "@/components/InfiniteList";
import { PostTime } from "@/components/PostTime";
import { boards, lean } from "@/lib/company-insight";
import type { CompanyMarket } from "@/lib/company-markets";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const filters = ["All", "Tokenized stocks", "SOL treasuries"] as const;
const PAGE = 24;
const href = (c: CompanyMarket) => `/topics/${encodeURIComponent(c.id)}`;
const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

const LEAN = {
  bullish: { label: "bullish", arrow: "↗", tone: "bg-[#f1faf6] text-bull" },
  bearish: { label: "bearish", arrow: "↘", tone: "bg-[#fff6f4] text-bear" },
  contested: { label: "Contested", arrow: "⇄", tone: "bg-accent-chip text-accent" },
} as const;

function LeanTag({ company: c }: { company: CompanyMarket }) {
  const side = lean(c);
  if (!side) return null;
  const share = side === "contested" ? "" : `${Math.round(((side === "bullish" ? c.bull : c.bear) / (c.bull + c.bear)) * 100)}% `;
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11.5px] font-medium ${LEAN[side].tone}`}>{LEAN[side].arrow} {share}{LEAN[side].label}</span>;
}

function StanceBar({ company: c }: { company: CompanyMarket }) {
  const total = c.bull + c.bear + c.neutral;
  if (!total) return <p className="text-xs text-ink-faint">No one has taken a side yet</p>;
  return (
    <div role="img" aria-label={`${c.bull} bullish, ${c.neutral} neutral, ${c.bear} bearish`}>
      <div className="mb-1.5 flex justify-between text-xs">
        <span className="text-bull">{c.bull} bullish</span>
        <span className="text-bear">{c.bear} bearish</span>
      </div>
      <div className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {c.bull > 0 && <span className="bg-emerald-600" style={{ flexGrow: c.bull }} />}
        {c.neutral > 0 && <span className="bg-[#cfd3de]" style={{ flexGrow: c.neutral }} />}
        {c.bear > 0 && <span className="bg-red-500" style={{ flexGrow: c.bear }} />}
      </div>
    </div>
  );
}

function Spark({ weeks }: { weeks: number[] }) {
  const [w, h] = [96, 28];
  const max = Math.max(...weeks, 1);
  if (weeks.length < 2) return <span className="block h-7 w-24" />;
  const points = weeks.map((n, i) => `${((i / (weeks.length - 1)) * w).toFixed(1)},${(h - 2 - (n / max) * (h - 4)).toFixed(1)}`).join(" ");
  return (
    <svg aria-hidden width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="text-accent">
      <polygon points={`0,${h} ${points} ${w},${h}`} fill="currentColor" opacity={0.08} />
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" />
    </svg>
  );
}

function Card({ company: c }: { company: CompanyMarket }) {
  const base = href(c);
  return (
    <li className="relative flex min-w-0 flex-col gap-4 rounded-xl border border-line bg-white p-4 transition-colors hover:border-accent sm:p-5">
      <div className="flex items-center gap-3">
        <Avatar name={c.name} image={c.image} person={false} className="size-11 text-sm" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[17px] leading-tight font-semibold tracking-tight">
            <Link prefetch={false} href={base} className="after:absolute after:inset-0 after:rounded-xl hover:text-accent">{c.name}</Link>
          </h3>
          <p className="truncate text-xs text-ink-soft">{c.headline ?? plural(c.about, "claim")}</p>
        </div>
        <LeanTag company={c} />
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-4">
        <StanceBar company={c} />
        <div className="text-right">
          <Spark weeks={c.weeks} />
          <p className="text-xs text-ink-soft tabular-nums" title="Claims a week, last 12 weeks">{plural(c.d7, "claim")} this week</p>
        </div>
      </div>
      {c.latest ? (
        <div className="min-h-[84px]">
          <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-ink-soft">
            Latest
            {c.latest.person && c.latest.speaker && (
              <>
                {" · "}
                <Link prefetch={false} href={`/people/${encodeURIComponent(c.latest.person)}`} className="relative z-10 font-medium text-ink hover:text-accent">{c.latest.speaker}</Link>
              </>
            )}
            {" · "}<PostTime at={c.latest.at} />
          </p>
          <Link prefetch={false} href={`/claims/${c.latest.claim}`} className="relative z-10 mt-1 line-clamp-3 text-sm leading-relaxed text-ink hover:text-accent">{c.latest.statement}</Link>
        </div>
      ) : <p className="min-h-[84px] text-sm text-ink-soft">No claims on record yet.</p>}
      <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-3">
        {c.voices.length > 0 && (
          <span aria-hidden className="flex -space-x-1.5">
            {c.voices.map(v => <Avatar key={v.id} name={v.name} image={v.image} className="size-6 text-[9px] ring-2 ring-white" />)}
          </span>
        )}
        <span className="text-xs text-ink-soft">{c.people ? plural(c.people, "voice") : plural(c.about, "claim")}</span>
        <span className="ml-auto flex flex-wrap justify-end gap-1.5">
          {c.tokens.map(({ mint, symbol, activity: a }) => (
            <Link key={mint} prefetch={false} href={`${base}?mint=${mint}`} aria-label={`${symbol} Solana activity for ${c.name}`}
              className="relative z-10 rounded bg-surface px-1.5 py-0.5 font-mono text-[11.5px] font-medium hover:bg-accent-chip hover:text-accent">
              {symbol}
              {a?.price != null && ` ${usd.format(a.price)}`}
              {a?.change != null && <span className={a.change >= 0 ? "text-bull" : "text-bear"}> {a.change > 0 ? "+" : ""}{a.change.toFixed(1)}%</span>}
            </Link>
          ))}
          {c.treasury && (
            <Link prefetch={false} href={`${base}#sol-treasury`} className="relative z-10 rounded bg-surface px-1.5 py-0.5 text-[11.5px] font-medium hover:bg-accent-chip hover:text-accent">SOL treasury</Link>
          )}
        </span>
      </div>
    </li>
  );
}

function Board({ title, hint, rows }: { title: string; hint: string; rows: { company: CompanyMarket; value: React.ReactNode }[] }) {
  return (
    <section className="rounded-xl border border-line bg-white p-4" title={hint}>
      <h2 className="text-xs font-medium text-ink-soft">{title}</h2>
      {rows.length ? (
        <ol className="mt-1">
          {rows.map(({ company: c, value }, i) => (
            <li key={c.id}>
              <Link prefetch={false} href={href(c)} className="group flex items-center gap-2.5 py-1.5">
                <Avatar name={c.name} image={c.image} person={false} className={i ? "size-7 text-[10px]" : "size-9 text-xs"} />
                <span className={`min-w-0 flex-1 truncate group-hover:text-accent ${i ? "text-sm font-medium" : "text-base font-semibold"}`}>{c.name}</span>
                <span className="shrink-0 text-[13px] tabular-nums">{value}</span>
              </Link>
            </li>
          ))}
        </ol>
      ) : <p className="mt-3 text-sm text-ink-faint">Not enough data this week.</p>}
    </section>
  );
}

export function CompanyList({ companies, initialQuery }: { companies: CompanyMarket[]; initialQuery: string }) {
  const [query, setQuery] = useState(initialQuery);
  const [count, setCount] = useState(PAGE);
  const [filter, setFilter] = useState<typeof filters[number]>("All");
  const board = useMemo(() => boards(companies), [companies]);
  const q = query.trim().toLowerCase();
  const results = companies.filter(c => c.name.toLowerCase().includes(q) ||
    c.tokens.some(t => t.symbol.toLowerCase().includes(q) || t.underlying.toLowerCase().includes(q)));
  const groups = {
    All: results,
    "Tokenized stocks": results.filter(c => c.tokens.length),
    "SOL treasuries": results.filter(c => c.treasury),
  };
  const matches = groups[filter];
  return (
    <>
      <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Board title="Most talked about" hint="Most claims in the last 7 days"
          rows={board.talked.map(c => ({ company: c, value: plural(c.d7, "claim") }))} />
        <Board title="Heating up" hint="Share of all company talk this week against the week before"
          rows={board.heating.map(c => ({ company: c, value: <span className="font-medium text-bull">×{c.heat.toFixed(1)}</span> }))} />
        <Board title="Most bullish" hint="Highest share of bullish claims about the company"
          rows={board.bullish.map(c => ({ company: c, value: <span className="text-bull">{Math.round((c.bull / (c.bull + c.bear)) * 100)}% bullish</span> }))} />
        <Board title="Most contested" hint="Bullish and bearish claims closest to even"
          rows={board.contested.map(c => ({ company: c, value: <><span className="text-bull">{c.bull}</span> – <span className="text-bear">{c.bear}</span></> }))} />
      </div>
      <section aria-label="Company directory" className="mt-8">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
          <label className="flex w-full items-center gap-2 rounded-lg border border-line bg-white px-3 text-ink-soft focus-within:border-accent sm:w-80">
            <svg aria-hidden className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
            <input type="search" aria-label="Search companies or tickers" placeholder="Search companies or tickers"
              value={query} onChange={e => { setQuery(e.target.value); setCount(PAGE); }}
              className="h-10 min-w-0 flex-1 text-sm text-ink outline-none" />
          </label>
          <div className="flex flex-wrap gap-2 sm:order-first">
            {filters.map(label => (
              <button key={label} type="button" aria-pressed={filter === label}
                onClick={() => { setFilter(label); setCount(PAGE); }}
                className="rounded-full border border-line bg-white px-3 py-2 text-[13px] font-medium hover:border-accent aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-white">
                {label} <span className="ml-1 text-xs tabular-nums opacity-75">{groups[label].length.toLocaleString("en-US")}</span>
              </button>
            ))}
          </div>
          <p role="status" className="sr-only">{matches.length.toLocaleString("en-US")} {matches.length === 1 ? "company" : "companies"}</p>
        </div>
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
          {matches.slice(0, count).map(c => <Card key={c.id} company={c} />)}
        </ul>
        {!matches.length && <p className="py-10 text-center text-sm text-ink-soft">No matching companies. Try a different name or filter.</p>}
        {count < matches.length && <ScrollTrigger onVisible={() => setCount(current => current + PAGE)} />}
      </section>
    </>
  );
}
