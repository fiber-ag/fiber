"use client";

import { PostTime } from "@/components/PostTime";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import type { MintInspectionResult } from "@/lib/solana";
import { talkVsTrade } from "@/lib/terminal";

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

/** What people say about the token's company, set beside what traders do with the token. */
export type Talk = { name: string; bull: number; bear: number; neutral: number; people: number };

function Share({ title, lead, tone, note, parts }: {
  title: string; lead: string; tone: string; note: string; parts: { label: string; n: number; text: string; bar: string }[];
}) {
  return (
    <div className="min-w-0">
      <p className="font-mono text-xs tracking-wider text-ink-faint uppercase">{title}</p>
      <p className={`mt-2 text-3xl font-semibold tracking-tight ${tone}`}>{lead}</p>
      <p className="mb-3 text-[13px] text-ink-soft">{note}</p>
      <div className="mb-1.5 flex justify-between gap-2 font-mono text-[11px] tabular-nums">
        {parts.map(p => <span key={p.label} className={p.text}>{p.label}</span>)}
      </div>
      <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-full">
        {parts.map(p => p.n > 0 && <span key={p.label} className={p.bar} style={{ flexGrow: p.n }} />)}
      </div>
    </div>
  );
}

const side = (upPct: number, up: string, down: string) =>
  upPct >= 50 ? { lead: `${upPct.toFixed(0)}% ${up}`, tone: "text-bull" } : { lead: `${(100 - upPct).toFixed(0)}% ${down}`, tone: "text-bear" };

/** `talk` adds the talk-versus-trade card on top; `chart` renders between it and the token card, so one lookup feeds both. */
export function MintInspector({ initialMint, discussionHref, talk, chart }: { initialMint: string; discussionHref?: string; talk?: Talk; chart?: ReactNode }) {
  const [loading, setLoading] = useState(true);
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
  const flow = ins?.tradeFlow;
  const buyPct = flow?.buySharePct ?? null;
  const sided = talk ? talk.bull + talk.bear : 0;
  const bullPct = sided ? (talk!.bull / sided) * 100 : 50;

  return (
    <section aria-label="Solana trading activity" className="min-w-0 space-y-5">
      {talk && sided > 0 && (
        <div className="rounded-2xl border border-line bg-white p-4 sm:p-6">
          <div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
            <Share title="What people say" {...side(bullPct, "bullish", "bearish")}
              note={`of ${sided} claims that take a side on ${talk.name}, from ${talk.people} ${talk.people === 1 ? "person" : "people"}`}
              parts={[
                { label: `${talk.bull} bullish`, n: talk.bull, text: "text-bull", bar: "bg-emerald-600" },
                { label: `${talk.neutral} neutral`, n: talk.neutral, text: "text-ink-soft", bar: "bg-[#cfd3de]" },
                { label: `${talk.bear} bearish`, n: talk.bear, text: "text-bear", bar: "bg-red-500" },
              ]} />
            {flow && buyPct !== null ? (
              <Share title="What traders do" {...side(buyPct, "buying", "selling")}
                note={`of recent DEX volume on ${ins?.pools[0]?.name ?? "the top pool"}`}
                parts={[
                  { label: `${usdCompact.format(flow.buyVolumeUsd)} bought (${flow.buyCount})`, n: flow.buyVolumeUsd, text: "text-bull", bar: "bg-emerald-600" },
                  { label: `${usdCompact.format(flow.sellVolumeUsd)} sold (${flow.sellCount})`, n: flow.sellVolumeUsd, text: "text-bear", bar: "bg-red-500" },
                ]} />
            ) : (
              <div>
                <p className="font-mono text-xs tracking-wider text-ink-faint uppercase">What traders do</p>
                <p className="mt-2 text-sm text-ink-soft">{loading ? "Loading trades…" : "No recent trades to compare."}</p>
              </div>
            )}
          </div>
          {buyPct !== null && (
            <p className="mt-5 border-t border-line pt-4 text-[17px]">
              <span className="font-semibold">{talkVsTrade(bullPct, buyPct).verdict}</span>{" "}
              <span className="text-ink-soft">{talkVsTrade(bullPct, buyPct).detail}</span>
            </p>
          )}
        </div>
      )}
      {chart}
      {loading && <p role="status" className="text-sm text-ink-soft">Loading token activity…</p>}

      {error && (
        <p role="alert" className="break-all rounded-lg border border-bear/30 bg-bear/10 px-3 py-2 text-sm text-bear">
          {error}
        </p>
      )}

      {ins && (
        <div className="space-y-6 rounded-2xl border border-line bg-white p-4 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              {ins.image && (
                <img src={ins.image} alt="" width={36} height={36} className="size-9 rounded-full border border-line object-cover" />
              )}
              <div className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h3 className="text-lg font-semibold text-ink">{ins.name}</h3>
                  <span className="rounded bg-sunk px-1.5 py-0.5 font-mono text-xs text-ink-soft">{ins.symbol}</span>
                  {result?.entityId && (
                    <Link href={discussionHref ?? `/topics/${encodeURIComponent(result.entityId)}?tab=latest`} className="text-xs font-medium text-accent hover:underline">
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

          <dl className="grid grid-cols-2 gap-y-5 border-y border-line py-5 sm:grid-cols-3 lg:grid-cols-6">
            <Metric label="Solana DEX price" value={fmtPrice(ins.priceUsd)} />
            <Metric label="FDV" value={ins.fdvUsd !== null ? usdCompact.format(ins.fdvUsd) : "—"} />
            <Metric label="24h Volume" value={ins.volume24hUsd !== null ? usdCompact.format(ins.volume24hUsd) : "—"} />
            <Metric label="Holders" value={fmtCount(ins.holdersCount)} />
            <Metric label="Top 10 Holders" value={ins.top10HoldersPct !== null ? `${ins.top10HoldersPct.toFixed(1)}%` : "—"} />
            <Metric label="GT Score" value={ins.gtScore !== null ? `${ins.gtScore.toFixed(0)}/100` : "—"} />
          </dl>

          {buyPct !== null && !talk && (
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

          <div className="grid gap-8 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
            <div>
              <h3 className="mb-3 font-semibold tracking-tight">Liquidity pools</h3>
              {!ins.pools.length && <p className="text-sm text-ink-soft">No Solana pools reported.</p>}
              <ul className="divide-y divide-line">
                {ins.pools.map(p => (
                  <li key={p.address} className="grid gap-3 py-4 sm:grid-cols-[minmax(0,1fr)_2fr] sm:items-center">
                    <a href={`https://solscan.io/account/${p.address}`} target="_blank" rel="noreferrer"
                      className="text-sm font-medium break-words hover:text-accent">
                      {p.name} ↗
                      <span className="mt-1 block text-xs font-normal text-ink-soft capitalize">{p.dex}</span>
                    </a>
                    <dl className="grid grid-cols-2 gap-3 text-sm tabular-nums sm:grid-cols-4 sm:text-right">
                      <div><dt className="mb-1 text-xs text-ink-soft">Liquidity</dt><dd>{p.reserveUsd == null ? "—" : usdCompact.format(p.reserveUsd)}</dd></div>
                      <div><dt className="mb-1 text-xs text-ink-soft">24h volume</dt><dd>{p.volume24hUsd == null ? "—" : usdCompact.format(p.volume24hUsd)}</dd></div>
                      <div><dt className="mb-1 text-xs text-ink-soft">24h change</dt>
                        <dd className={!p.priceChange24h ? "" : p.priceChange24h > 0 ? "text-bull" : "text-bear"}>{fmtPct(p.priceChange24h)}</dd>
                      </div>
                      <div><dt className="mb-1 text-xs text-ink-soft">24h buys / sells</dt><dd>{fmtCount(p.buys24h)} / {fmtCount(p.sells24h)}</dd></div>
                    </dl>
                  </li>
                ))}
              </ul>
            </div>
            <div className="lg:border-l lg:border-line lg:pl-6">
              <h3 className="mb-3 font-semibold tracking-tight">Recent discussion</h3>
              {!result.relatedClaims.length && <p className="text-sm text-ink-soft">No statements about {ins.symbol} yet.</p>}
              <ul className="divide-y divide-line">
                {result.relatedClaims.map(c => (
                  <li key={c.id} className="py-4">
                    <Link href={`/claims/${encodeURIComponent(c.id)}`} className="block text-sm leading-relaxed hover:text-accent">
                      <span className="mb-1 block text-xs text-ink-soft">
                        {c.speaker && <strong className="font-medium text-ink">{c.speaker} · </strong>}
                        {c.subject} · <PostTime at={c.createdAt} />
                      </span>
                      <span className="line-clamp-3">{c.statement}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-soft">{label}</dt>
      <dd className="mt-1 text-lg font-semibold text-ink tabular-nums">{value}</dd>
    </div>
  );
}
