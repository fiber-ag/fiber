import type { SignalMove } from "@/lib/signal-moves";

const percent = new Intl.NumberFormat("en", {
  style: "percent",
  maximumFractionDigits: 2,
  signDisplay: "exceptZero",
});
const formatMove = (value: number) => percent.format(value / 100);

// `direct` holds targets the claim names; any other move is a macro proxy, labelled with the tags (`via`) behind it.
export function MoveStrip({ moves, direct, via }: { moves: readonly SignalMove[]; direct: ReadonlySet<string>; via: string }) {
  if (!moves.length) return null;
  return (
    <section aria-label="Market move after this claim" className="mt-4 border-t border-line pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-[13px] font-semibold">Market move after this claim</h3>
        <a href="https://www.coingecko.com/" className="text-xs text-ink-soft hover:underline">Data: CoinGecko</a>
      </div>
      <ul className="mt-2 flex flex-wrap gap-2">
        {moves.map((move) => (
          <li key={`${move.target}/${move.window}`} className="flex flex-wrap items-baseline gap-x-2 rounded-md bg-sunk px-2 py-1 text-xs tabular-nums">
            <span className="font-medium">{move.label}{move.target.startsWith("cat:") && " market cap"}</span>
            {!direct.has(move.target) && via && <span className="text-ink-faint">via {via}</span>}
            <span className="text-ink-soft">+{move.window}</span>
            <span className={move.pctMove > 0 ? "font-semibold text-bull" : move.pctMove < 0 ? "font-semibold text-bear" : "font-semibold"}>
              {formatMove(move.pctMove)}
            </span>
            <span className="text-ink-soft">{move.benchmarkLabel} {formatMove(move.benchmarkPct)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
