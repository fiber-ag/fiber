import Link from "next/link";
import { formatUnits, formatUsd, listTreasuries } from "@/lib/treasury";

export const dynamic = "force-dynamic";

export default async function TreasuriesPage() {
  const rows = await listTreasuries();
  const asOf = rows.find((r) => r.close_day)?.close_day;
  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">SOL treasuries</h1>
      <p className="text-[13px] text-ink-soft">
        Public companies&apos; reported SOL balances. Open a company to see how much of each change in dollar value came
        from SOL added or removed and how much from SOL&apos;s price.
      </p>
      {rows.length === 0 && <p className="text-ink-soft">No treasury data yet. Run `fiber treasury backfill`.</p>}
      <div className="overflow-x-auto rounded-xl border border-line bg-surface">
        <table className="w-full text-[13px]">
          <thead className="text-left text-ink-faint">
            <tr className="border-b border-line">
              <th className="px-4 py-2 font-medium">Company</th>
              <th className="px-4 py-2 text-right font-medium">Reported SOL</th>
              <th className="px-4 py-2 font-medium">As of</th>
              <th className="px-4 py-2 text-right font-medium">Last change</th>
              <th className="px-4 py-2 text-right font-medium">Value at last close</th>
              <th className="px-4 py-2 text-right font-medium">Reports</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.treasury_id} className="border-b border-line last:border-0">
                <td className="px-4 py-2 font-medium">
                  {r.entity_id ? (
                    <Link href={`/companies/${encodeURIComponent(r.entity_id)}`} className="hover:text-accent">
                      {r.name}
                    </Link>
                  ) : (
                    r.name
                  )}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">{formatUnits(r.balance)}</td>
                <td className="px-4 py-2">
                  <a href={r.source_url} target="_blank" rel="noreferrer" className="text-ink-soft hover:text-ink hover:underline">
                    {r.balance_date}
                  </a>
                </td>
                <td className={`px-4 py-2 text-right tabular-nums ${r.net_change >= 0 ? "text-bull" : "text-bear"}`}>
                  {r.net_change >= 0 ? "+" : "−"}
                  {formatUnits(Math.abs(r.net_change))}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">
                  {r.close === null ? "—" : formatUsd(r.balance * r.close).replace(/^\+/, "")}
                </td>
                <td className="px-4 py-2 text-right tabular-nums text-ink-soft">{r.reports}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-[12px] text-ink-faint">
        Data:{" "}
        <a href="https://www.coingecko.com" target="_blank" rel="noreferrer" className="underline">
          CoinGecko
        </a>{" "}
        public treasury balances and the Solana SOL/USDC pool close{asOf ? ` of ${asOf}` : ""}. A rise in reported holdings
        can include staking rewards.
      </p>
    </div>
  );
}
