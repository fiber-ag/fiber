import Link from "next/link";
import type { StoryRowView } from "@/lib/stories";

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2, signDisplay: "exceptZero" });
export const formatMove = (value: number) => percent.format(value / 100);
const BENCHMARK: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL" };

export function moveName(m: StoryRowView["moves"][number]) {
  return m.label ?? m.target.split(":")[1]?.replace(/-/g, " ") ?? m.target;
}

export function MoveChips({ moves }: { moves: StoryRowView["moves"] }) {
  return (
    <ul className="flex flex-wrap gap-2">
      {moves.map((m) => (
        <li key={m.target} className="flex flex-wrap items-baseline gap-x-2 rounded-md bg-sunk px-2 py-1 text-xs tabular-nums">
          <span className="font-medium">{moveName(m)}{m.target.startsWith("cat:") && " market cap"}</span>
          <span className="text-ink-soft">move after</span>
          <span className={m.pct_move > 0 ? "font-semibold text-bull" : m.pct_move < 0 ? "font-semibold text-bear" : "font-semibold"}>{formatMove(m.pct_move)}</span>
          <span className="text-ink-soft">{BENCHMARK[m.benchmark] ?? m.benchmark} {formatMove(m.benchmark_pct)}</span>
        </li>
      ))}
    </ul>
  );
}

/** One story in the ranked list: title, whether it is heating up, how old it is, its size, the brief's headline and its top market moves. */
export function StoryRow({ story: s }: { story: StoryRowView }) {
  const up = s.heat >= s.heat_prev;
  return (
    <article className="py-4">
      <h2 className="text-[17px] leading-snug font-semibold">
        <Link href={`/stories/${s.id}`} className="hover:underline">{s.title}</Link>
      </h2>
      <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[13px] text-ink-faint tabular-nums">
        <span className={up ? "text-bull" : "text-bear"} title={`Heat ${s.heat.toFixed(1)}, was ${s.heat_prev.toFixed(1)} the day before`}>{up ? "▲" : "▼"} {s.heat.toFixed(1)}</span>
        <span>day {s.day}</span>
        <span>{s.claims} claims · {s.sources} sources</span>
      </p>
      {s.headline && <p className="mt-2 text-[15px] leading-relaxed text-ink-soft">{s.headline}</p>}
      {s.moves.length > 0 && <div className="mt-3"><MoveChips moves={s.moves.slice(0, 2)} /></div>}
    </article>
  );
}
