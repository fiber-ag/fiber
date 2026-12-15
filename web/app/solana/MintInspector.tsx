"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { MintInspectionResult } from "@/lib/solana";

export type QuickMint = { symbol: string; name: string; mint: string };

const usdCompact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});

const fmtPrice = (n: number | null) =>
  n === null
    ? "—"
    : `$${n.toLocaleString("en-US", {
        minimumFractionDigits: n >= 1 ? 2 : 4,
        maximumSignificantDigits: n < 1 ? 4 : 6,
      })}`;

const fmtPct = (n: number | null) => (n === null ? "—" : `${n > 0 ? "+" : ""}${n.toFixed(2)}%`);
const fmtCount = (n: number | null) => (n === null ? "—" : n.toLocaleString("en-US"));

export function MintInspector({ quickMints, initialMint }: { quickMints: readonly QuickMint[]; initialMint?: string }) {
  const [loading, setLoading] = useState(!!initialMint);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MintInspectionResult | null>(null);

  useEffect(() => {
    if (!initialMint) return;
    const controller = new AbortController();
    async function inspect(mint: string) {
      try {
        const res = await fetch(`/api/solana/inspect?mint=${encodeURIComponent(mint)}`, { signal: controller.signal });
        const body = await res.json();
        if (res.ok) setResult(body);
        else setError(body.error || "Token lookup failed.");
      } catch {
        if (!controller.signal.aborted) setError("Couldn’t load this token. Please try again.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void inspect(initialMint);
    return () => controller.abort();
  }, [initialMint]);

  const ins = result?.inspection;
  const buyPct = ins?.tradeFlow.buySharePct ?? null;

  return (
    <section className="min-w-0 rounded-[16px] border border-line bg-[#f6f7ff] p-5">
      {!quickMints.length ? (
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold tracking-tight">Solana trading activity</h2>
          <Link className="text-sm text-accent" href="/solana?view=companies">Close ×</Link>
        </div>
      ) : (
        <>
          <h2 className="text-lg font-semibold tracking-tight">Explore a token</h2>
          <p className="mt-1 text-sm text-ink-soft">See liquidity, trading activity and what people say.</p>
          <form action="/solana" className="mt-4 flex gap-2">
            <input
              name="mint"
              required
              defaultValue={initialMint}
              autoComplete="off"
              placeholder="Paste a Solana mint address"
              aria-label="Solana SPL mint address"
              className="min-w-0 flex-1 rounded-lg border border-line bg-white px-3 py-2.5 text-sm focus:border-accent focus:outline-none"
            />
            <button type="submit" className="rounded-lg bg-accent px-4 text-sm font-medium text-white hover:opacity-90">Inspect</button>
          </form>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {quickMints.map(q => (
              <Link key={q.mint} href={`/solana?mint=${encodeURIComponent(q.mint)}`} title={q.name}
                aria-current={initialMint === q.mint ? "page" : undefined}
                className="rounded-full border border-line bg-white px-2.5 py-1 text-xs font-medium hover:border-accent aria-current:border-accent aria-current:text-accent">
                {q.symbol}
              </Link>
            ))}
          </div>
        </>
      )}
      {loading && <p role="status" className="mt-5 text-sm text-ink-soft">Loading token activity…</p>}

      {error && (
        <p role="alert" className="mt-4 break-all rounded-lg border border-bear/30 bg-bear/10 px-3 py-2 text-sm text-bear">
          {error}
        </p>
      )}

      {ins && (
        <div className="mt-5 space-y-5 rounded-[12px] bg-white p-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              {ins.image && (
                <img src={ins.image} alt="" width={36} height={36} className="size-9 rounded-full border border-line object-cover" />
              )}
              <div>
                <div className="flex flex-wrap items-baseline gap-2">
                  <h3 className="text-lg font-semibold text-ink">{ins.name}</h3>
                  <span className="rounded bg-sunk px-1.5 py-0.5 font-mono text-xs text-ink-soft">{ins.symbol}</span>
                  {result?.entityId && (
                    <Link href={`/topics/${encodeURIComponent(result.entityId)}`} className="text-xs font-medium text-accent hover:underline">
                      Fiber discussion →
                    </Link>
                  )}
                </div>
                <p className="mt-0.5 font-mono text-[11px] text-ink-faint break-all">{ins.mint}</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <a
                href={`https://solscan.io/token/${encodeURIComponent(ins.mint)}`}
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-line px-2.5 py-1 text-ink-soft hover:border-accent hover:text-accent"
              >
                Solscan ↗
              </a>
              <a
                href={`https://www.geckoterminal.com/solana/tokens/${encodeURIComponent(ins.mint)}`}
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-line px-2.5 py-1 text-ink-soft hover:border-accent hover:text-accent"
              >
                GeckoTerminal ↗
              </a>
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Metric label="Price" value={fmtPrice(ins.priceUsd)} />
            <Metric label="FDV" value={ins.fdvUsd !== null ? usdCompact.format(ins.fdvUsd) : "—"} />
            <Metric label="24h Volume" value={ins.volume24hUsd !== null ? usdCompact.format(ins.volume24hUsd) : "—"} />
            <Metric label="Holders" value={fmtCount(ins.holdersCount)} />
            <Metric label="Top 10 Holders" value={ins.top10HoldersPct !== null ? `${ins.top10HoldersPct.toFixed(1)}%` : "—"} />
            <Metric label="GT Score" value={ins.gtScore !== null ? `${ins.gtScore.toFixed(0)}/100` : "—"} />
          </dl>

          {buyPct !== null && (
            <div className="rounded-lg border border-line bg-sunk/30 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                <span className="font-medium text-ink">
                  Recent DEX trade flow ({ins.pools[0]?.name ?? "top pool"})
                </span>
                <span className="font-mono tabular-nums text-ink-soft">
                  Buys {usdCompact.format(ins.tradeFlow.buyVolumeUsd)} ({ins.tradeFlow.buyCount}) / Sells{" "}
                  {usdCompact.format(ins.tradeFlow.sellVolumeUsd)} ({ins.tradeFlow.sellCount})
                </span>
              </div>
              <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-bear/40">
                <div className="bg-bull" style={{ width: `${Math.max(0, Math.min(100, buyPct))}%` }} />
              </div>
              <div className="mt-1 flex justify-between font-mono text-[11px] tabular-nums">
                <span className="text-bull">{buyPct.toFixed(1)}% buy volume</span>
                <span className="text-bear">{(100 - buyPct).toFixed(1)}% sell volume</span>
              </div>
            </div>
          )}

          {ins.pools.length > 0 && (
            <div>
              <h4 className="mb-2 text-xs font-semibold tracking-wider text-ink-faint uppercase">Deepest Solana DEX pools</h4>
              <div className="overflow-x-auto rounded-lg border border-line">
                <table className="w-full text-left text-xs tabular-nums">
                  <thead className="bg-sunk/50 text-[11px] text-ink-faint">
                    <tr>
                      <th className="px-3 py-2 font-medium">Pool</th>
                      <th className="px-3 py-2 font-medium">DEX</th>
                      <th className="px-3 py-2 text-right font-medium">Liquidity</th>
                      <th className="px-3 py-2 text-right font-medium">24h Vol</th>
                      <th className="px-3 py-2 text-right font-medium">24h</th>
                      <th className="px-3 py-2 text-right font-medium">24h Buys / Sells</th>
                      <th className="px-3 py-2 text-right font-medium">Onchain</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {ins.pools.map((p) => (
                      <tr key={p.address}>
                        <td className="px-3 py-2 font-medium text-ink">{p.name}</td>
                        <td className="px-3 py-2 font-mono text-ink-soft">{p.dex}</td>
                        <td className="px-3 py-2 text-right font-mono text-ink">
                          {p.reserveUsd !== null ? usdCompact.format(p.reserveUsd) : "—"}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-ink">
                          {p.volume24hUsd !== null ? usdCompact.format(p.volume24hUsd) : "—"}
                        </td>
                        <td
                          className={`px-3 py-2 text-right font-mono ${
                            p.priceChange24h === null ? "text-ink-faint" : p.priceChange24h >= 0 ? "text-bull" : "text-bear"
                          }`}
                        >
                          {fmtPct(p.priceChange24h)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-ink-soft">
                          <span className="text-bull">{fmtCount(p.buys24h)}</span> /{" "}
                          <span className="text-bear">{fmtCount(p.sells24h)}</span>
                        </td>
                        <td className="px-3 py-2 text-right">
                          <a
                            href={`https://solscan.io/account/${encodeURIComponent(p.address)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="text-accent hover:underline"
                          >
                            Solscan ↗
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div>
            <h4 className="mb-2 text-xs font-semibold tracking-wider text-ink-faint uppercase">
              What people are saying ({result?.relatedClaims.length ?? 0})
            </h4>
            {result && result.relatedClaims.length > 0 ? (
              <ul className="divide-y divide-line rounded-lg border border-line">
                {result.relatedClaims.map((c) => (
                  <li key={c.id} className="px-3 py-2.5 text-sm">
                    <Link href={`/claims/${encodeURIComponent(c.id)}`} className="block hover:text-accent">
                      <span className="font-medium text-ink">{c.statement}</span>
                    </Link>
                    <p className="mt-0.5 text-xs text-ink-faint">
                      {c.speaker ? `${c.speaker} · ` : ""}
                      {c.stance ? `${c.stance} · ` : ""}
                      {c.createdAt.slice(0, 10)}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-lg border border-line bg-sunk/30 px-3 py-2.5 text-xs text-ink-faint">
                No claims about {ins.symbol} yet.
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-line bg-sunk/30 px-3 py-2">
      <dt className="text-[10px] tracking-wider text-ink-faint uppercase">{label}</dt>
      <dd className="mt-0.5 font-mono text-sm font-semibold text-ink tabular-nums">{value}</dd>
    </div>
  );
}
