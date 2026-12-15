"use client";

import { useState } from "react";
import { Dropdown } from "./Dropdown";
import { PriceChart } from "./PriceChart";
import { INTERVALS, fitInterval, type ChartPin, type Interval } from "@/lib/terminal";

/** A token's live price, fed by the same CoinGecko stream as the overview chart, with any `claims` pinned where they were said. */
export function LiveChart({ symbol, logo, claims = [] }: { symbol: string; logo: string | null; claims?: ChartPin[] }) {
  const oldest = claims.at(-1);
  // The finest interval whose history still reaches the oldest claim, so every pin has a bar.
  const [interval, setInterval] = useState<Interval>(oldest ? fitInterval(oldest.at, Date.now()) : "1h");
  const [selected, setSelected] = useState<number | null>(null);
  return (
    <section className={`flex flex-col overflow-hidden rounded-2xl border border-line bg-bg ${claims.length ? "h-[360px] sm:h-[460px]" : "h-[300px] sm:h-[380px]"}`} aria-label={`${symbol} live price`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-3 py-2 text-sm">
        <span className="mr-auto font-medium">Live price · USD</span>
        {claims.length > 0 && (
          <span className="flex items-center gap-3 text-xs text-ink-soft">
            {claims.length} claims pinned where they were said
            <span className="flex items-center gap-1"><span className="size-2.5 rounded-full border-2 border-bull" />Bullish</span>
            <span className="flex items-center gap-1"><span className="size-2.5 rounded-full border-2 border-bear" />Bearish</span>
          </span>
        )}
        <Dropdown label="Interval" value={interval} onChange={setInterval} width={160} align="right" options={INTERVALS.map((i) => ({ value: i.id, label: i.label }))}>
          {interval}
        </Dropdown>
      </div>
      <PriceChart symbol={symbol} logo={logo ?? undefined} interval={interval} claims={claims} selected={selected} onSelect={setSelected} focus={oldest?.at ?? null} />
    </section>
  );
}
