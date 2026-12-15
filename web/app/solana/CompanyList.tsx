"use client";

import Link from "next/link";
import { useState } from "react";
import { Avatar } from "@/components/Avatar";
import { ScrollTrigger } from "@/components/InfiniteList";
import { PostTime } from "@/components/PostTime";
import type { CompanyMarket } from "@/lib/company-markets";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const volume = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact" });
const filters = ["All", "Tokenized stocks", "SOL treasuries"] as const;

function CompanyRow({ company: c }: { company: CompanyMarket }) {
  const base = `/companies/${encodeURIComponent(c.id)}`;
  const view = c.opinion;
  return (
    <li className="grid items-start gap-4 px-4 py-5 sm:px-6 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] md:gap-8">
      <div className="flex items-start gap-3">
        <Link prefetch={false} href={base} className="group flex min-w-0 flex-1 items-center gap-3">
          <Avatar name={c.name} image={c.image} person={false} className="size-11 shrink-0 rounded-xl text-sm" />
          <div className="min-w-0">
            <h3 className="font-semibold tracking-tight break-words group-hover:text-accent">{c.name}</h3>
            <p className="mt-0.5 text-xs text-ink-soft">
              {c.about ? `${c.about} ${c.about === 1 ? "mention" : "mentions"}` : "View company"} →
            </p>
          </div>
        </Link>
        {c.treasury && <Link prefetch={false} href={`${base}#sol-treasury`}
          className="rounded-full bg-accent-chip px-2 py-1 text-xs font-medium text-accent hover:underline">SOL treasury</Link>}
      </div>
      <div className="min-w-0 space-y-4">
        {view && (
          <div>
            <div className="flex items-center gap-2 text-xs text-ink-soft">
              <Link prefetch={false} className="flex items-center gap-2 text-sm font-medium text-ink hover:text-accent" href={`/people/${encodeURIComponent(view.person)}`}>
                <Avatar name={view.speaker} image={view.image} className="size-6 text-[10px]" />
                {view.speaker}
              </Link>
              <span>·</span><PostTime at={view.at} />
            </div>
            <Link prefetch={false} href={`/claims/${view.claim}`} className="mt-2 line-clamp-3 text-[15px] leading-relaxed text-ink hover:text-accent">{view.statement}</Link>
          </div>
        )}
        {!!c.tokens.length && (
          <div className="divide-y divide-line rounded-xl bg-surface px-3 text-sm tabular-nums">
            {c.tokens.map(({ mint, symbol, activity: a }) => (
              <Link key={mint} prefetch={false} href={`${base}?mint=${mint}`}
                aria-label={`View ${symbol} Solana activity for ${c.name}`}
                className="group grid grid-cols-[1fr_auto_auto_16px] items-center gap-x-3 gap-y-1 py-3 sm:grid-cols-[1fr_1fr_1fr_1.4fr_16px]">
                <span className="font-semibold group-hover:text-accent">{symbol}</span>
                <span className="text-right">{a?.price == null ? "—" : usd.format(a.price)}</span>
                <span className={`text-right text-xs font-medium ${a?.change == null ? "text-ink-soft" : a.change >= 0 ? "text-bull" : "text-bear"}`}>
                  {a?.change == null ? "—" : `${a.change > 0 ? "+" : ""}${a.change.toFixed(2)}%`} · 24h
                </span>
                <span className="col-span-3 row-start-2 text-xs text-ink-soft sm:col-span-1 sm:row-auto sm:text-right">
                  {a?.volume == null ? "View activity" : `${volume.format(a.volume)} 24h vol`}
                </span>
                <span aria-hidden className="text-accent group-hover:translate-x-0.5">→</span>
              </Link>
            ))}
          </div>
        )}
        {!view && !c.tokens.length && <Link href={base} prefetch={false} className="inline-block py-2 text-sm text-accent hover:underline">View company coverage →</Link>}
      </div>
    </li>
  );
}

export function CompanyList({ companies, initialQuery }: { companies: CompanyMarket[]; initialQuery: string }) {
  const [query, setQuery] = useState(initialQuery);
  const [count, setCount] = useState(25);
  const [filter, setFilter] = useState<typeof filters[number]>("All");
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
    <section aria-label="Company directory" className="pt-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap gap-2">
          {filters.map(label => (
            <button key={label} type="button" aria-pressed={filter === label}
              onClick={() => { setFilter(label); setCount(25); }}
              className="rounded-full border border-line bg-white px-3 py-2 text-[13px] font-medium hover:border-accent aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-white">
              {label} <span className="ml-1 text-xs tabular-nums opacity-75">{groups[label].length}</span>
            </button>
          ))}
        </div>
        <label className="flex w-full items-center gap-2 rounded-xl border border-line bg-white px-3 text-ink-soft focus-within:border-accent sm:w-80">
          <svg aria-hidden className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
          <input type="search" aria-label="Search companies or tickers" placeholder="Search companies or tickers"
            value={query} onChange={e => { setQuery(e.target.value); setCount(25); }}
            className="h-10 min-w-0 flex-1 text-sm text-ink outline-none" />
        </label>
      </div>
      <div className="overflow-hidden rounded-2xl border border-line bg-white">
        <div className="hidden grid-cols-[1fr_2fr] gap-8 border-b border-line bg-surface px-6 py-3 text-[13px] font-medium text-ink-soft md:grid">
          <span>Company</span><span>Latest opinion &amp; token prices</span>
        </div>
        <ul className="divide-y divide-line">
          {matches.slice(0, count).map(c => <CompanyRow key={c.id} company={c} />)}
        </ul>
        {!matches.length && <p className="p-8 text-center text-sm text-ink-soft">No matching companies. Try a different name or filter.</p>}
      </div>
      {count < matches.length && <ScrollTrigger onVisible={() => setCount(count + 25)} />}
    </section>
  );
}
