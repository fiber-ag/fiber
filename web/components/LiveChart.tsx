"use client";

import { useState } from "react";
import { Dropdown } from "./Dropdown";
import { PriceChart } from "./PriceChart";
import { INTERVALS, type Interval } from "@/lib/terminal";

const none = () => {};

/** A token's live price on its own, fed by the same CoinGecko stream as the overview chart. */
export function LiveChart({ symbol, logo }: { symbol: string; logo: string | null }) {
  const [interval, setInterval] = useState<Interval>("1h");
  return (
    <section className="flex h-[300px] flex-col overflow-hidden rounded-2xl border border-line bg-bg sm:h-[380px]" aria-label={`${symbol} live price`}>
      <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-sm">
        <span className="mr-auto font-medium">Live price · USD</span>
        <Dropdown label="Interval" value={interval} onChange={setInterval} width={160} align="right" options={INTERVALS.map((i) => ({ value: i.id, label: i.label }))}>
          {interval}
        </Dropdown>
      </div>
      <PriceChart symbol={symbol} logo={logo ?? undefined} interval={interval} claims={[]} selected={null} onSelect={none} focus={null} />
    </section>
  );
}
