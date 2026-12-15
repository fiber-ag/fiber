"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { isSolanaAddress } from "@/lib/solana-parse";
import { recommendations, type MarketAsset } from "@/lib/market-assets";

function destination(asset: MarketAsset) {
  return `/topics/${encodeURIComponent(asset.id)}${asset.mint ? `?mint=${asset.mint}` : ""}`;
}

export function TokenSearch({ assets }: { assets: MarketAsset[] }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const term = query.trim();
  const key = term.toLowerCase();
  const matches = term ? assets.filter(a =>
    a.symbol.toLowerCase().includes(key) || a.name.toLowerCase().includes(key) || a.mint?.startsWith(term)
  ).sort((a, b) => Number(b.symbol.toLowerCase() === key) - Number(a.symbol.toLowerCase() === key)) : [];
  const address = isSolanaAddress(term);
  const suggestions = recommendations(assets);
  return (
    <section className="rounded-2xl border border-line bg-[#f6f7ff] p-5">
      <h2 className="text-lg font-semibold tracking-tight">Explore a token</h2>
      <form className="mt-3 flex gap-2" onSubmit={event => {
        event.preventDefault();
        if (address) router.push(`/solana?view=activity&mint=${encodeURIComponent(term)}`);
        else if (matches.length) router.push(destination(matches[0]));
      }}>
        <input type="search" required value={query} onChange={e => setQuery(e.target.value)}
          aria-label="Token name, symbol or Solana mint" placeholder="Name, symbol or Solana mint" autoComplete="off"
          className="min-w-0 flex-1 rounded-lg border border-line bg-white px-3 py-2.5 text-sm focus:border-accent focus:outline-none" />
        <button disabled={!address && !matches.length} className="rounded-lg bg-accent px-4 text-sm font-medium text-white disabled:opacity-60">Inspect</button>
      </form>
      {term ? (
        <div className="mt-2 max-h-72 divide-y divide-line overflow-y-auto text-sm">
          {matches.map(a => (
            <Link key={a.id} href={destination(a)} prefetch={false} className="flex items-center gap-2 py-3 hover:text-accent">
              <strong>{a.symbol}</strong><span className="truncate">{a.name}</span>
              <span className="ml-auto shrink-0 text-xs text-ink-soft">{a.mint ? "Solana" : "Market"} ↗</span>
            </Link>
          ))}
          {!matches.length && !address && <p role="status" className="py-2 text-ink-soft">No matching token. Try a symbol or a full Solana mint.</p>}
        </div>
      ) : suggestions.length > 0 && (
        <>
          <p className="mt-4 text-xs font-medium text-ink-soft">Most discussed on Fiber</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {suggestions.map(a => (
              <Link key={a.id} href={destination(a)} title={`${a.name} · ${a.claimCount} statements`}
                className="rounded-full border border-line bg-white px-2.5 py-1 text-xs font-medium hover:border-accent hover:text-accent">
                {a.symbol}
              </Link>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
