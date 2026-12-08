"use client";

import { useState } from "react";
import { Dropdown } from "./Dropdown";
import { PriceChart } from "./PriceChart";
import { TokenDetails } from "./TokenDetails";
import { INTERVALS, fitInterval, type Interval } from "@/lib/terminal";
import type { SignalView } from "@/lib/types";

/** An asset's price with its claims pinned where they were made, beside the same details panel as the terminal. */
export function EntityChart({ symbol, logo, claims }: { symbol: string; logo: string | null; claims: SignalView[] }) {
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
    <section className="grid overflow-hidden rounded-2xl border border-line bg-surface lg:grid-cols-[minmax(0,1fr)_340px]" aria-label={`${symbol} price`}>
      <div className="flex h-[520px] min-w-0 flex-col">
        <div className="flex items-center justify-end border-b border-line px-2 py-1.5">
          <Dropdown label="Interval" value={interval} onChange={setInterval} width={160} align="right" options={INTERVALS.map((i) => ({ value: i.id, label: i.label }))}>
            {interval}
          </Dropdown>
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
      <aside className="flex max-h-[520px] min-h-0 flex-col border-t border-line lg:border-t-0 lg:border-l">
        <TokenDetails symbol={symbol} logo={logo ?? undefined} live={live} />
      </aside>
    </section>
  );
}
