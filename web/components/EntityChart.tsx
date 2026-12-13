"use client";

import { useState } from "react";
import { Dropdown } from "./Dropdown";
import { PriceChart } from "./PriceChart";
import { TokenDetails } from "./TokenDetails";
import { INTERVALS, fitInterval, type Interval } from "@/lib/terminal";
import type { SignalView } from "@/lib/types";

/** An asset's price with its claims pinned where they were made, beside the same details panel as the terminal. */
export function EntityChart({ symbol, logo, claims }: { symbol: string; logo: string | null; claims: SignalView[] }) {
  const [expanded, setExpanded] = useState(false);
  const oldest = claims.at(-1);
  // The finest interval whose history still reaches the oldest claim on the page, so every pin has a bar.
  const [interval, setInterval] = useState<Interval>(oldest ? fitInterval(oldest.at, Date.now()) : "1d");
  const [selected, setSelected] = useState<number | null>(null);
  const [live, setLive] = useState<number | null>(null);

  function select(id: number) {
    setSelected(id);
    document.querySelector(`[data-signal="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  return (
    <section className={`grid overflow-hidden rounded-xl border border-line bg-bg ${expanded ? "" : "lg:grid-cols-[minmax(0,1fr)_320px]"}`} aria-label={`${symbol} price`}>
      <div className={`flex min-w-0 flex-col ${expanded ? "h-[76dvh]" : "h-[360px] sm:h-[520px]"}`}>
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-sm">
          <span className="mr-auto font-medium">Price · USD</span>
          <Dropdown label="Interval" value={interval} onChange={setInterval} width={160} align="right" options={INTERVALS.map((i) => ({ value: i.id, label: i.label }))}>
            {interval}
          </Dropdown>
          <button type="button" aria-pressed={expanded} className="rounded-md border border-line px-2 py-1 hover:bg-surface" onClick={() => setExpanded(!expanded)}>
            {expanded ? "Restore" : "Expand ↗"}
          </button>
        </div>
        <PriceChart
          symbol={symbol}
          logo={logo ?? undefined}
          interval={interval}
          claims={claims}
          selected={selected}
          onSelect={select}
          // Open on the stretch the page's claims cover, so each gets room for a callout.
          focus={oldest?.at ?? null}
          onPrice={setLive}
        />
      </div>
      <aside className={`flex min-h-0 min-w-0 flex-col border-t border-line ${expanded ? "" : "lg:max-h-[520px] lg:border-t-0 lg:border-l"}`}>
        <TokenDetails reader symbol={symbol} logo={logo ?? undefined} live={live} />
      </aside>
    </section>
  );
}
