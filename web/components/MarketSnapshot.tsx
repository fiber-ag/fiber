import Link from "next/link";
import { Avatar } from "./Avatar";
import type { CompanyMarket, TopVoice } from "@/lib/company-markets";
import { formatUnits, type TreasurySplitRow } from "@/lib/treasury";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const compact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });
const heading = "text-[11px] font-semibold tracking-wider text-ink-faint uppercase";

/** The company overview's side column: Solana listings, who talks about it most, and its SOL treasury. */
export function MarketSnapshot({ base, tokens, voices, splits }: { base: string; tokens: CompanyMarket["tokens"]; voices: TopVoice[]; splits: TreasurySplitRow[] }) {
  const held = splits.at(-1);
  if (!tokens.length && !voices.length && !held) return null;
  return (
    <section aria-label="Market snapshot" className="divide-y divide-line rounded-xl border border-line bg-bg text-[13px] *:p-4">
      {tokens.length > 0 && (
        <div>
          <h2 className={heading}>Tokenized stock on Solana</h2>
          <ul className="mt-2">
            {tokens.map(t => {
              const a = t.activity;
              const change = a?.change ?? null;
              return (
                <li key={t.mint}>
                  <Link href={`${base}?mint=${t.mint}`} className="group flex items-center justify-between gap-3 py-2">
                    <span className="min-w-0">
                      <span className="block font-medium text-ink group-hover:text-accent">{t.symbol}</span>
                      <span className="block text-xs text-ink-soft">{a?.volume != null ? `${compact.format(a.volume)} vol 24h` : "No recent volume"}</span>
                    </span>
                    <span className="text-right tabular-nums">
                      <span className="block font-medium text-ink">{a?.price != null ? usd.format(a.price) : "—"}</span>
                      {change !== null && <span className={`block text-xs ${change >= 0 ? "text-bull" : "text-bear"}`}>{change > 0 ? "+" : ""}{change.toFixed(2)}%</span>}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {voices.length > 0 && (
        <div>
          <h2 className={heading}>Top voices</h2>
          <ul className="mt-2">
            {voices.map(v => (
              <li key={v.id}>
                <Link href={`/people/${encodeURIComponent(v.id)}`} className="group flex items-center gap-3 py-1.5">
                  <Avatar name={v.name} image={v.image} className="size-7 text-[10px]" />
                  <span className="min-w-0 flex-1 truncate font-medium text-ink group-hover:text-accent">{v.name}</span>
                  <span className="text-xs text-ink-soft tabular-nums">{v.count} {v.count === 1 ? "statement" : "statements"}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {held && (
        <div>
          <h2 className={heading}>SOL treasury</h2>
          <a href="#sol-treasury" className="mt-2 block hover:text-accent">
            <span className="block text-lg font-semibold text-ink tabular-nums">{formatUnits(held.end_units)} SOL</span>
            <span className="block text-xs text-ink-soft">
              {held.end_price != null && `${compact.format(held.end_units * held.end_price)} · `}reported {held.end_date}
            </span>
          </a>
        </div>
      )}
    </section>
  );
}
