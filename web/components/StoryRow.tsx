import Link from "next/link";
import { entityHref } from "@/lib/format";
import { activityOf, type Activity as ActivityState, type StoryMove, type StoryRowView } from "@/lib/stories";
import { Avatar } from "./Avatar";
import { EntityChip } from "./EntityChip";

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2, signDisplay: "exceptZero" });
export const formatMove = (value: number) => percent.format(value / 100);
const BENCHMARK: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL" };
const tone = (v: number) => (v > 0 ? "text-bull" : v < 0 ? "text-bear" : "text-ink-soft");

export function moveName(m: StoryMove) {
  return m.entity?.name ?? m.label ?? m.target.split(":")[1]?.replace(/-/g, " ") ?? m.target;
}

/** A token's logo and its move since the story opened; hovering names the token and the benchmark it is read against. */
function MoveChip({ move: m }: { move: StoryMove }) {
  const bench = `${BENCHMARK[m.benchmark] ?? m.benchmark} ${formatMove(m.benchmark_pct)}`;
  const pct = <span className={`font-semibold ${tone(m.pct_move)}`}>{formatMove(m.pct_move)}</span>;
  if (!m.entity) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sunk px-2 py-1 text-xs tabular-nums" title={`Since the story opened; ${bench} over the same window`}>
        <span className="font-medium">{moveName(m)}</span>
        {pct}
      </span>
    );
  }
  const note = (
    <>
      {m.label && <>{m.label}. </>}Since the story opened: <span className={`font-semibold ${tone(m.pct_move)}`}>{formatMove(m.pct_move)}</span>, against {bench} over the same window.
    </>
  );
  return (
    <EntityChip id={m.entity.id} name={m.entity.name} image={m.entity.image} person={false} href={entityHref({ id: m.entity.id, type: "asset" })} note={note}>
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sunk py-0.5 pr-2.5 pl-0.5 text-xs tabular-nums transition-colors hover:bg-line">
        <Avatar name={m.entity.name} image={m.entity.image} person={false} className="size-6 text-[9px]" />
        {pct}
      </span>
    </EntityChip>
  );
}

/** Moves as ranked rows with a bar scaled to the largest move, for the story page's side rail. */
export function MoveList({ moves }: { moves: StoryMove[] }) {
  const max = Math.max(...moves.map((m) => Math.abs(m.pct_move)), 1);
  return (
    <ul className="space-y-1">
      {moves.map((m) => {
        const bench = `${BENCHMARK[m.benchmark] ?? m.benchmark} ${formatMove(m.benchmark_pct)}`;
        const row = (
          <span className="grid w-full grid-cols-[1.75rem_1fr_auto] items-center gap-x-2 rounded-md px-1.5 py-1.5 text-[13px] tabular-nums transition-colors hover:bg-sunk">
            {m.entity ? <Avatar name={m.entity.name} image={m.entity.image} person={false} className="size-7 text-[10px]" /> : <span />}
            <span className="min-w-0">
              <span className="block truncate font-medium">{moveName(m)}</span>
              <span className="mt-1 block h-1 rounded-full bg-sunk">
                <span className={`block h-1 rounded-full ${m.pct_move >= 0 ? "bg-bull" : "bg-bear"}`} style={{ width: `${(Math.abs(m.pct_move) / max) * 100}%` }} />
              </span>
            </span>
            <span className="text-right">
              <span className={`block font-semibold ${tone(m.pct_move)}`}>{formatMove(m.pct_move)}</span>
              <span className="block text-[11px] text-ink-faint">{bench}</span>
            </span>
          </span>
        );
        return (
          <li key={m.target}>
            {m.entity ? (
              <EntityChip id={m.entity.id} name={m.entity.name} image={m.entity.image} person={false} wide href={entityHref({ id: m.entity.id, type: "asset" })} note={<>{m.label && <>{m.label}. </>}Since the story opened, against {bench} over the same window.</>}>
                {row}
              </EntityChip>
            ) : row}
          </li>
        );
      })}
    </ul>
  );
}

export function MoveChips({ moves }: { moves: StoryMove[] }) {
  return (
    <ul className="flex flex-wrap gap-2">
      {moves.map((m) => <li key={m.target}><MoveChip move={m} /></li>)}
    </ul>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const Flame = () => (
  <svg viewBox="0 0 12 12" className="size-3" aria-hidden><path fill="currentColor" d="M6.4.6c.3 1.8-.6 2.8-1.4 3.7C4.2 5.1 3.5 6 3.5 7.3a2.5 2.5 0 0 0 5 .1c0-.7-.2-1.2-.5-1.7.9.4 1.6 1.4 1.6 2.6A3.6 3.6 0 0 1 6 11.6a3.8 3.8 0 0 1-3.8-3.8c0-1.9 1-3 1.9-4C5 2.8 5.9 1.9 6.4.6Z" /></svg>
);
const Spark = () => (
  <svg viewBox="0 0 12 12" className="size-3" aria-hidden><path fill="currentColor" d="M6 .8 7.3 4.7 11.2 6 7.3 7.3 6 11.2 4.7 7.3.8 6l3.9-1.3Z" /></svg>
);
const Down = () => (
  <svg viewBox="0 0 12 12" className="size-3" aria-hidden><path fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" d="M6 2v8M2.5 6.5 6 10l3.5-3.5" /></svg>
);
const Dash = () => (
  <svg viewBox="0 0 12 12" className="size-3" aria-hidden><path stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" d="M2.5 6h7" /></svg>
);

const ACTIVITY: Record<ActivityState, { label: string; badge: string; bar: string; icon: React.ReactNode }> = {
  heating: { label: "Heating", badge: "bg-warn/12 text-warn", bar: "bg-warn", icon: <Flame /> },
  new: { label: "New", badge: "bg-accent-chip text-accent", bar: "bg-accent", icon: <Spark /> },
  steady: { label: "Steady", badge: "bg-sunk text-ink-soft", bar: "bg-ink-soft", icon: <Dash /> },
  cooling: { label: "Cooling", badge: "bg-sunk text-ink-faint", bar: "bg-ink-faint", icon: <Down /> },
  quiet: { label: "Quiet", badge: "text-ink-faint ring-1 ring-line ring-inset", bar: "bg-ink-faint", icon: null },
};

/** Claims per day over the last week as small bars; today's bar takes the state's colour. */
function DailyBars({ daily, bar }: { daily: number[]; bar: string }) {
  const max = Math.max(...daily, 1);
  return (
    <span className="flex h-[18px] items-end gap-[2px]" aria-hidden>
      {daily.map((n, i) => (
        <span
          key={i}
          className={`w-1 rounded-[1px] ${i === daily.length - 1 ? bar : "bg-ink-faint/50"}`}
          style={{ height: `${n ? Math.max(18, (n / max) * 100) : 8}%` }}
        />
      ))}
    </span>
  );
}

/** How busy the story is: a state badge, a week of daily claims, and today's sources and claims that rank it. */
export function Activity({ story: s }: { story: Pick<StoryRowView, "heat" | "heat_prev" | "today" | "yesterday" | "daily" | "day"> }) {
  const state = ACTIVITY[activityOf(s)];
  const title = `Last 24h: ${plural(s.today.sources, "source")}, ${plural(s.today.claims, "claim")}. The 24h before: ${plural(s.yesterday.sources, "source")}, ${plural(s.yesterday.claims, "claim")}. Bars: claims per day, last 7 days.`;
  return (
    <span className="inline-flex items-center gap-2" title={title}>
      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-[1px] text-[12px] font-medium ${state.badge}`}>
        {state.icon}
        {state.label}
      </span>
      <DailyBars daily={s.daily} bar={state.bar} />
      {s.today.claims > 0 && <span>{plural(s.today.claims, "claim")} · {plural(s.today.sources, "source")} today</span>}
    </span>
  );
}

/** One story in the ranked list: title, how busy it is, how old it is, its size, the brief's headline and its top market moves. */
export function StoryRow({ story: s }: { story: StoryRowView }) {
  return (
    <article className="py-4">
      <h2 className="text-[17px] leading-snug font-semibold">
        <Link href={`/stories/${s.id}`} className="hover:underline">{s.title}</Link>
      </h2>
      <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[13px] text-ink-faint tabular-nums">
        <Activity story={s} />
        <span>day {s.day}</span>
        <span>{s.claims} claims · {s.sources} sources</span>
      </p>
      {s.headline && <p className="mt-2 text-[15px] leading-relaxed text-ink-soft">{s.headline}</p>}
      {s.moves.length > 0 && <div className="mt-3"><MoveChips moves={s.moves.slice(0, 4)} /></div>}
    </article>
  );
}
