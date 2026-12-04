"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useLiveSignals } from "./LiveFeed";
import { PriceChart, TokenLogo } from "./PriceChart";
import { KIND_LABEL, formatAgo } from "@/lib/format";
import { INTERVALS, claimTokens, fitInterval, tokenMenu, type Interval } from "@/lib/terminal";
import type { SignalView } from "@/lib/types";

type Props = { initial: SignalView[]; query: string; afterId: number; logos: Record<string, string> };

const POLARITY_TEXT: Record<string, string> = { bullish: "text-bull", bearish: "text-bear" };

export function Terminal({ initial, query, afterId, logos }: Props) {
  const { items, fresh } = useLiveSignals(initial, query, afterId);
  const start = initial.find((s) => claimTokens(s).length) ?? null;
  const [selected, setSelected] = useState<number | null>(start?.id ?? null);
  const [symbol, setSymbol] = useState(start ? claimTokens(start)[0] : "BTC");
  const [interval, setInterval] = useState<Interval>(start ? fitInterval(start.at, Date.now()) : "1h");
  const [showClaims, setShowClaims] = useState(true);

  const claim = items.find((s) => s.id === selected) ?? null;
  const menu = useMemo(() => tokenMenu(items), [items]);
  const onChart = useMemo(() => items.filter((s) => claimTokens(s).includes(symbol)), [items, symbol]);
  // Only a pick from the list moves the chart; a pin click selects in place.
  const [focus, setFocus] = useState<string | null>(start?.at ?? null);

  function pick(s: SignalView, token = claimTokens(s)[0]) {
    setSelected(s.id);
    if (token) setSymbol(token);
    setInterval(fitInterval(s.at, Date.now()));
    setFocus(s.at);
  }

  function selectPin(id: number) {
    setSelected(id);
    document.querySelector(`[data-claim="${id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  return (
    // Fixed under the 60px nav so the chart owns the whole viewport, past the page container and footer.
    <div
      className={`fixed inset-x-0 top-[60px] bottom-0 z-10 grid bg-bg ${
        showClaims ? "grid-rows-[3fr_2fr] lg:grid-cols-[minmax(0,1fr)_400px] lg:grid-rows-1" : "grid-rows-1"
      }`}
    >
      <section className="flex min-h-0 min-w-0 flex-col">
        <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
          <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none]" role="tablist" aria-label="Token">
            {menu.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={t === symbol}
                onClick={() => setSymbol(t)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 font-mono text-[12px] ${t === symbol ? "bg-sunk font-semibold text-ink" : "text-ink-faint hover:text-ink"}`}
              >
                <TokenLogo symbol={t} src={logos[t]} />
                {t}
              </button>
            ))}
          </div>
          <div className="flex shrink-0 gap-0.5 border-l border-line pl-2" role="tablist" aria-label="Interval">
            {INTERVALS.map(({ id }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={id === interval}
                onClick={() => setInterval(id)}
                className={`rounded-md px-2 py-1 font-mono text-[12px] ${id === interval ? "bg-sunk font-semibold text-ink" : "text-ink-faint hover:text-ink"}`}
              >
                {id}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setShowClaims((v) => !v)}
            aria-pressed={showClaims}
            className={`shrink-0 rounded-md border-l border-line px-2 py-1 text-[12px] ${showClaims ? "text-ink" : "text-ink-faint hover:text-ink"}`}
          >
            Claims
          </button>
        </div>
        <PriceChart symbol={symbol} logo={logos[symbol]} interval={interval} claims={onChart} selected={selected} onSelect={selectPin} focus={focus} />
        {claim && (
          <div className="border-t border-line px-3 py-2 text-[13px]">
            <span className="text-ink-faint">{claim.speaker.name}: </span>
            <span className="text-ink">{claim.statement}</span>{" "}
            <Link href={`/signals/${claim.id}`} className="text-accent hover:underline">
              Open claim
            </Link>
          </div>
        )}
      </section>

      <aside className={`min-h-0 flex-col border-t border-line lg:border-t-0 lg:border-l ${showClaims ? "flex" : "hidden"}`} aria-label="Claims">
        <div className="flex items-center justify-between border-b border-line px-3 py-2.5">
          <h2 className="text-[13px] font-semibold">Claims</h2>
          <span className="text-[11px] text-ink-faint tabular-nums">{items.length} loaded · live</span>
        </div>
        <ol className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
          {items.length === 0 && <li className="p-6 text-center text-sm text-ink-soft">No claims yet.</li>}
          {items.map((s) => {
            const tokens = claimTokens(s);
            const on = s.id === selected;
            return (
              <li key={s.id} className={`${on ? "bg-accent-chip" : fresh.has(s.id) ? "flash" : ""}`} data-claim={s.id}>
                <button type="button" onClick={() => pick(s)} aria-pressed={on} className="block w-full px-3 pt-2.5 text-left hover:bg-sunk/60">
                  <span className="flex items-center gap-2 text-[11px] text-ink-faint">
                    <span suppressHydrationWarning>{formatAgo(s.at, Date.now())}</span>
                    <span>·</span>
                    <span className="truncate">{s.source.name}</span>
                    <span className="ml-auto shrink-0">{KIND_LABEL[s.kind]}</span>
                  </span>
                  <span className="mt-1 line-clamp-3 block text-[13px] leading-snug text-ink">{s.statement}</span>
                  <span className="mt-1 block truncate text-[12px] text-ink-soft">{s.speaker.name}</span>
                </button>
                <div className="flex flex-wrap items-center gap-1 px-3 pt-1.5 pb-2.5">
                  {tokens.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => pick(s, t)}
                      className={`inline-flex items-center gap-1 rounded border border-line py-px pr-1.5 pl-1 font-mono text-[11px] hover:border-accent ${on && t === symbol ? "border-accent text-accent" : (POLARITY_TEXT[s.polarity] ?? "text-ink-soft")}`}
                    >
                      <TokenLogo symbol={t} src={logos[t]} size={14} />
                      {t}
                    </button>
                  ))}
                  {tokens.length === 0 && <span className="text-[11px] text-ink-faint">No token tagged</span>}
                </div>
              </li>
            );
          })}
        </ol>
      </aside>
    </div>
  );
}
