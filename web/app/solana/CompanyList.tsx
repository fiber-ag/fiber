"use client";

import Link from "next/link";
import { useState } from "react";
import { Avatar } from "@/components/Avatar";
import { ScrollTrigger } from "@/components/InfiniteList";
import type { CompanyMarket } from "@/lib/company-markets";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const volume = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact" });

export function CompanyList({ companies, initialQuery }: { companies: CompanyMarket[]; initialQuery: string }) {
  const [query, setQuery] = useState(initialQuery);
  const [count, setCount] = useState(25);
  const q = query.trim().toLowerCase();
  const matches = companies.filter(c => c.name.toLowerCase().includes(q) ||
    c.tokens.some(t => t.symbol.toLowerCase().includes(q) || t.underlying.toLowerCase().includes(q)));
  return (
    <section className="mx-auto max-w-4xl">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line py-6">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">Companies <span className="ml-1 text-sm font-normal text-ink-soft">{matches.length}</span></h2>
          <p className="mt-1 text-sm text-ink-soft">CoinGecko market prices and volume across exchanges. Open a token for Solana activity.</p>
        </div>
        <input type="search" aria-label="Search companies or tickers" placeholder="Search companies or tickers"
          value={query} onChange={e => { setQuery(e.target.value); setCount(25); }}
          className="h-10 w-full rounded-lg border border-line px-3 text-sm outline-none focus:border-accent sm:w-72" />
      </div>
      <ul className="divide-y divide-line">
        {matches.slice(0, count).map(c => (
          <li key={c.id} className="py-5">
            <Link prefetch={false} href={`/companies/${encodeURIComponent(c.id)}`} className="group flex items-center gap-3">
              <Avatar name={c.name} image={c.image} person={false} className="size-10 text-sm" />
              <h3 className="text-lg font-semibold tracking-tight group-hover:text-accent">{c.name}</h3>
              {c.about > 0 && <span className="ml-auto shrink-0 text-xs text-ink-soft">{c.about} {c.about === 1 ? "mention" : "mentions"}</span>}
            </Link>
            <div className="mt-3 sm:ml-[52px]">
              {c.tokens.length ? c.tokens.map(({ mint, symbol, activity: a }) => (
                <Link key={mint} prefetch={false} href={`/solana?view=companies&mint=${encodeURIComponent(mint)}${q ? "&q=" + encodeURIComponent(query) : ""}#activity`}
                  className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-surface px-3 py-3 text-sm tabular-nums hover:bg-accent-chip">
                  <span className="font-semibold">{symbol}</span>
                  {a?.price != null && <span>{usd.format(a.price)}</span>}
                  {a?.change != null && <span className={a.change >= 0 ? "text-bull" : "text-bear"}>{a.change > 0 ? "+" : ""}{a.change.toFixed(2)}% · 24h</span>}
                  {a?.volume != null && <span className="text-ink-soft">{volume.format(a.volume)} 24h volume</span>}
                  {a?.updated && <time className="text-xs text-ink-soft" dateTime={a.updated}>{a.updated.slice(0, 10)}</time>}
                  <span className="ml-auto font-medium text-accent">Solana activity →</span>
                </Link>
              )) : c.opinion ? (
                <>
                  <Link className="text-sm font-medium hover:underline" href={`/people/${encodeURIComponent(c.opinion.person)}`}>{c.opinion.speaker}</Link>
                  <span className="text-xs text-ink-soft"> · Opinion summary</span>
                  <Link href={`/claims/${c.opinion.claim}`} className="mt-1 block leading-relaxed hover:text-accent">{c.opinion.statement}</Link>
                </>
              ) : (
                <Link href={`/topics/${encodeURIComponent(c.id)}`} className="text-sm text-ink-soft hover:text-accent">No speaker opinions yet. Browse claims →</Link>
              )}
            </div>
          </li>
        ))}
      </ul>
      {!matches.length && <p className="py-8 text-ink-soft">No companies match “{query}”.</p>}
      {count < matches.length && <ScrollTrigger onVisible={() => setCount(count + 25)} />}
    </section>
  );
}
