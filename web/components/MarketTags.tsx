export type MarketDirection = "up" | "down" | "neutral";

export type SignalMarketTag = {
  target: string;
  direction: MarketDirection;
};

export type MarketTally = {
  target: string;
  up: number;
  down: number;
  neutral: number;
  total: number;
};

const TARGET_LABELS: Record<string, string> = {
  rates: "Rates",
  inflation: "Inflation",
  equities: "Equities",
  credit: "Credit",
  usd: "USD",
  oil: "Oil",
  labor: "Labor",
  liquidity: "Liquidity",
  "cat:solana-ecosystem": "Solana Ecosystem",
  "cat:solana-meme-coins": "Solana Meme",
  "cat:artificial-intelligence": "AI",
  "cat:depin": "DePIN",
  "cat:real-world-assets-rwa": "RWA",
  "cat:decentralized-finance-defi": "DeFi",
};

const DIRECTION_STYLE: Record<MarketDirection, { symbol: string; className: string; label: string }> = {
  up: { symbol: "▲", className: "text-bull", label: "up" },
  down: { symbol: "▼", className: "text-bear", label: "down" },
  neutral: { symbol: "●", className: "text-ink-faint", label: "neutral" },
};

export function formatMarketTarget(target: string): string {
  if (TARGET_LABELS[target]) return TARGET_LABELS[target];
  const raw = target.replace(/^(?:coin|cat):/, "");
  return raw
    .split("-")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

export function MarketTags({ markets }: { markets: SignalMarketTag[] }) {
  if (!markets.length) return null;
  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-1.5 text-[12px]"
      aria-label="Fiber market classification"
      title="Fiber's automated market classification (not fact)"
    >
      <span className="text-[11px] font-medium uppercase tracking-wider text-ink-faint">
        Fiber classification
      </span>
      {markets.map((m) => {
        const dir = DIRECTION_STYLE[m.direction];
        return (
          <span
            key={m.target}
            className="inline-flex items-center gap-1 rounded-full border border-line bg-sunk px-2 py-0.5 text-ink-soft"
            title={`${formatMarketTarget(m.target)}: ${dir.label} (Fiber classification)`}
          >
            <span className={dir.className} aria-hidden="true">
              {dir.symbol}
            </span>
            <span>{formatMarketTarget(m.target)}</span>
          </span>
        );
      })}
    </div>
  );
}

export function MarketTallyBar({ tallies }: { tallies: MarketTally[] }) {
  if (!tallies.length) return null;
  return (
    <section
      className="rounded-xl border border-line bg-surface p-4"
      aria-label="Fiber market classification tally"
    >
      <div className="mb-2 flex items-center justify-between text-[12px] text-ink-faint">
        <span className="font-semibold uppercase tracking-wider">Markets</span>
        <span>Fiber classification</span>
      </div>
      <div className="flex flex-wrap gap-2 text-[13px]">
        {tallies.map((t) => (
          <div
            key={t.target}
            className="inline-flex items-center gap-2 rounded-full border border-line bg-sunk px-3 py-1"
          >
            <span className="font-medium text-ink">{formatMarketTarget(t.target)}</span>
            <span className="inline-flex items-center gap-1.5 text-[12px] tabular-nums">
              <span className="text-bull">▲{t.up}</span>
              <span className="text-bear">▼{t.down}</span>
              <span className="text-ink-faint">●{t.neutral}</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
