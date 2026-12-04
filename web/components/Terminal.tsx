"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Dropdown } from "./Dropdown";
import { useLiveSignals } from "./LiveFeed";
import { PriceChart, TokenLogo } from "./PriceChart";
import { Splitter, usePaneSize } from "./Splitter";
import { TokenDetails } from "./TokenDetails";
import { KIND_LABEL, formatAgo } from "@/lib/format";
import { INTERVALS, claimTokens, fitInterval, tokenChoices, type Interval } from "@/lib/terminal";
import type { SignalView } from "@/lib/types";

type Props = {
  initial: SignalView[];
  query: string;
  afterId: number;
  logos: Record<string, string>;
};

/** The rail holds one toggle per side panel; today that is the claims list. */
const CLAIMS_ICON = (
  <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
    <path d="M4 6h16M4 12h10M4 18h13" />
  </svg>
);

const POLARITY_TEXT: Record<string, string> = {
  bullish: "text-bull",
  bearish: "text-bear",
};

export function Terminal({ initial, query, afterId, logos }: Props) {
  const { items, fresh } = useLiveSignals(initial, query, afterId);
  const start = initial.find((s) => claimTokens(s).length) ?? null;
  const [selected, setSelected] = useState<number | null>(start?.id ?? null);
  const [symbol, setSymbol] = useState(start ? claimTokens(start)[0] : "BTC");
  const [interval, setInterval] = useState<Interval>(start ? fitInterval(start.at, Date.now()) : "1h");
  const [showClaims, setShowClaims] = useState(true);
  const claimsPane = usePaneSize({
    key: "fiber.claimsWidth",
    initial: 400,
    min: 280,
    max: 720,
  });
  const detailsPane = usePaneSize({
    key: "fiber.detailsHeight",
    initial: 280,
    min: 120,
    max: 640,
  });
  const [live, setLive] = useState<{ symbol: string; price: number } | null>(null);

  const claim = items.find((s) => s.id === selected) ?? null;
  const choices = useMemo(() => tokenChoices(items, Object.keys(logos)), [items, logos]);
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
    <div className="fixed inset-x-0 top-[60px] bottom-0 z-10 flex bg-bg">
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
          <Dropdown
            label="Token"
            value={symbol}
            onChange={setSymbol}
            searchable
            width={260}
            options={choices.map(({ symbol: t, count }) => ({
              value: t,
              label: t,
              icon: <TokenLogo symbol={t} src={logos[t]} />,
              hint: count ? `${count} claim${count === 1 ? "" : "s"}` : undefined,
              group: count || ["BTC", "ETH", "SOL"].includes(t) ? "In claims" : "All tokens",
            }))}
          >
            <TokenLogo symbol={symbol} src={logos[symbol]} />
            {symbol}
          </Dropdown>
          <span className="h-4 w-px bg-line" aria-hidden="true" />
          <Dropdown label="Interval" value={interval} onChange={setInterval} width={160} options={INTERVALS.map((i) => ({ value: i.id, label: i.label }))}>
            {interval}
          </Dropdown>
        </div>
        <PriceChart
          symbol={symbol}
          logo={logos[symbol]}
          interval={interval}
          claims={onChart}
          selected={selected}
          onSelect={selectPin}
          focus={focus}
          onPrice={(price) => setLive({ symbol, price })}
        />
        {claim && (
          <div className="border-t border-line px-3 py-2 text-[13px]">
            <span className="text-ink-faint">{claim.speaker.name}: </span>
            <span className="text-ink">{claim.statement}</span>{" "}
            <Link href={`/signals/${claim.id}`} className="text-accent hover:underline">
              Open claim
            </Link>
          </div>
        )}
        <Splitter axis="y" pane={detailsPane} label="Resize token details" />
        <div style={{ height: detailsPane.size }} className="flex min-h-0 shrink-0 flex-col">
          <TokenDetails symbol={symbol} logo={logos[symbol]} live={live?.symbol === symbol ? live.price : null} />
        </div>
      </section>

      {showClaims && (
        <>
          <div className="hidden lg:flex">
            <Splitter axis="x" pane={claimsPane} label="Resize claims panel" />
          </div>
          {/* Docked beside the chart on wide screens; over it on narrow ones, so the rail stays reachable. */}
          <aside
            style={{ "--claims": `${claimsPane.size}px` } as React.CSSProperties}
            className="absolute inset-y-0 right-11 left-0 z-20 flex min-h-0 flex-col bg-bg lg:static lg:z-auto lg:w-[var(--claims)] lg:shrink-0"
            aria-label="Claims"
          >
            <div className="flex h-[39px] shrink-0 items-center gap-2 border-b border-line pr-2 pl-3">
              <h2 className="text-[13px] font-semibold">Claims</h2>
              <span className="text-[11px] text-ink-faint tabular-nums">{items.length} loaded · live</span>
              <button
                type="button"
                onClick={() => setShowClaims(false)}
                aria-label="Close claims"
                className="ml-auto grid size-7 place-items-center rounded-md text-ink-faint hover:bg-sunk hover:text-ink"
              >
                <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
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
        </>
      )}

      <nav className="flex w-11 shrink-0 flex-col items-center gap-1 border-l border-line py-2" aria-label="Panels">
        <button
          type="button"
          onClick={() => setShowClaims((v) => !v)}
          aria-pressed={showClaims}
          aria-label="Claims"
          className={`group relative grid size-8 place-items-center rounded-lg ${showClaims ? "bg-sunk text-ink" : "text-ink-faint hover:bg-sunk/60 hover:text-ink"}`}
        >
          {CLAIMS_ICON}
          <span
            role="tooltip"
            className="pointer-events-none absolute top-1/2 right-full mr-2 -translate-y-1/2 rounded-md border border-line bg-surface px-2 py-1 text-[12px] whitespace-nowrap text-ink opacity-0 shadow-lg shadow-black/40 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            Claims
          </span>
        </button>
      </nav>
    </div>
  );
}
