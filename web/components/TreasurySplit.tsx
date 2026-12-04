import { formatUnits, formatUsd, type TreasurySplitRow } from "@/lib/treasury";

// Two bars per interval between reported SOL balances: SOL added or removed (valued at the end close) and the
// price move on the starting SOL. They add up to the change in value. All numbers come from treasury_splits.

function Bar({ label, value, max }: { label: string; value: number; max: number }) {
  const pct = max ? (Math.abs(value) / max) * 50 : 0;
  const up = value >= 0;
  return (
    <div className="grid grid-cols-[9.5rem_1fr_5.5rem] items-center gap-3 text-[13px]">
      <span className="text-ink-soft">{label}</span>
      <div className="relative h-3 rounded-sm bg-sunk" role="img" aria-label={`${label}: ${formatUsd(value)}`}>
        <div className="absolute inset-y-0 left-1/2 w-px bg-line" />
        <div
          className={`absolute inset-y-0 rounded-sm ${up ? "bg-bull" : "bg-bear"}`}
          style={up ? { left: "50%", width: `${pct}%` } : { right: "50%", width: `${pct}%` }}
        />
      </div>
      <span className={`text-right tabular-nums font-medium ${up ? "text-bull" : "text-bear"}`}>{formatUsd(value)}</span>
    </div>
  );
}

const SHOWN = 3;

export function TreasurySplit({ splits }: { splits: TreasurySplitRow[] }) {
  if (!splits.length) return null;
  const priced = splits.filter((s) => s.total_usd !== null);
  const max = Math.max(0, ...priced.flatMap((s) => [Math.abs(s.units_effect_usd!), Math.abs(s.price_effect_usd!)]));
  const pool = splits[0].pool;
  const periods = [...splits].reverse();
  const newest = periods.slice(0, SHOWN);
  const older = periods.slice(SHOWN);
  return (
    <section className="rounded-xl border border-line bg-surface p-5">
      <h2 className="text-[15px] font-semibold">SOL treasury: what changed the dollar value</h2>
      <p className="mt-1 text-[13px] text-ink-soft">
        Between two reported balances: SOL added or removed (valued at the later close) and SOL&apos;s price move on the
        SOL already held. The two add up to the estimated change in value.
      </p>
      {/* Newest periods first; older ones fold away so the claims below stay in reach. */}
      <ol className="mt-4 space-y-4">
        {newest.map((s) => {
          const delta = s.end_units - s.start_units;
          return (
            <li key={s.start_date} className="space-y-1.5">
              <div className="flex flex-wrap items-baseline gap-x-3 text-[13px]">
                <span className="font-medium">
                  {s.start_date} → {s.end_date}
                </span>
                <span className="text-ink-soft">
                  {formatUnits(s.start_units)} → {formatUnits(s.end_units)} SOL ({delta >= 0 ? "+" : "−"}
                  {formatUnits(Math.abs(delta))})
                </span>
                <a href={s.end_source_url} target="_blank" rel="noreferrer" className="text-ink-faint hover:text-ink hover:underline">
                  filing
                </a>
              </div>
              {s.total_usd === null ? (
                <p className="text-[13px] text-ink-faint">No pool close within 3 days of both dates; no split shown.</p>
              ) : (
                <>
                  <Bar label={delta >= 0 ? "SOL added" : "SOL removed"} value={s.units_effect_usd!} max={max} />
                  <Bar label="SOL price move" value={s.price_effect_usd!} max={max} />
                  <div className="text-[12px] text-ink-faint">
                    Total {formatUsd(s.total_usd)} · SOL ${s.start_price!.toFixed(2)} ({s.start_price_day}) → $
                    {s.end_price!.toFixed(2)} ({s.end_price_day})
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ol>
      {older.length > 0 && (
        <details className="group mt-4">
          <summary className="w-fit cursor-pointer list-none text-[13px] font-medium text-ink-faint hover:text-ink">
            <span className="group-open:hidden">Show {older.length} earlier period{older.length === 1 ? "" : "s"} ▾</span>
            <span className="hidden group-open:inline">Hide earlier periods ▴</span>
          </summary>
          <ol className="mt-4 space-y-4">
        {older.map((s) => {
          const delta = s.end_units - s.start_units;
          return (
            <li key={s.start_date} className="space-y-1.5">
              <div className="flex flex-wrap items-baseline gap-x-3 text-[13px]">
                <span className="font-medium">
                  {s.start_date} → {s.end_date}
                </span>
                <span className="text-ink-soft">
                  {formatUnits(s.start_units)} → {formatUnits(s.end_units)} SOL ({delta >= 0 ? "+" : "−"}
                  {formatUnits(Math.abs(delta))})
                </span>
                <a href={s.end_source_url} target="_blank" rel="noreferrer" className="text-ink-faint hover:text-ink hover:underline">
                  filing
                </a>
              </div>
              {s.total_usd === null ? (
                <p className="text-[13px] text-ink-faint">No pool close within 3 days of both dates; no split shown.</p>
              ) : (
                <>
                  <Bar label={delta >= 0 ? "SOL added" : "SOL removed"} value={s.units_effect_usd!} max={max} />
                  <Bar label="SOL price move" value={s.price_effect_usd!} max={max} />
                  <div className="text-[12px] text-ink-faint">
                    Total {formatUsd(s.total_usd)} · SOL ${s.start_price!.toFixed(2)} ({s.start_price_day}) → $
                    {s.end_price!.toFixed(2)} ({s.end_price_day})
                  </div>
                </>
              )}
            </li>
          );
        })}
          </ol>
        </details>
      )}
      <p className="mt-4 border-t border-line pt-3 text-[12px] text-ink-faint">
        Data:{" "}
        <a href="https://www.coingecko.com" target="_blank" rel="noreferrer" className="underline">
          CoinGecko
        </a>{" "}
        public treasury balances (as-of dates) and daily closes of the{" "}
        <a href={`https://www.geckoterminal.com/solana/pools/${pool}`} target="_blank" rel="noreferrer" className="underline">
          SOL/USDC pool
        </a>{" "}
        on Solana. Balances may include staking rewards. Estimates, not reported figures.
      </p>
    </section>
  );
}
