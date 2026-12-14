import Link from "next/link";
import { entityHref, formatAgo } from "@/lib/format";
import { chartRuns, type MoveSeries } from "@/lib/move-series";
import { activityOf, type EntityRef, type FollowedStory, type FollowReason, type Momentum, type StoryMove, type StoryMoveChart, type StoryRowView, type StoryVoice } from "@/lib/stories";
import { Avatar } from "./Avatar";
import { EntityChip } from "./EntityChip";
import { Box, SubTitle } from "./Page";
import { StoryFollowButton } from "./Prefs";

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2, signDisplay: "exceptZero" });
export const formatMove = (value: number) => percent.format(value / 100);
export const BENCHMARK: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL" };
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

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 6 });
const shortDay = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const W = 288;
const H = 44;

/** A move's USD price across the story's window as a thin line over a faint area; a price cut off by gaps on both sides is a dot. */
function MoveChart({ series, name, pct }: { series: MoveSeries; name: string; pct: number }) {
  if (series.points.length < 2) return null;
  const runs = chartRuns(series, W, H);
  const xy = ([x, y]: [number, number]) => `${x.toFixed(1)},${y.toFixed(1)}`;
  const line = runs.map((r) => (r.length > 1 ? `M${r.map(xy).join("L")}` : `M${xy(r[0])}h0.01`)).join("");
  const area = runs.filter((r) => r.length > 1).map((r) => `M${r[0][0].toFixed(1)},${H}L${r.map(xy).join("L")}L${r[r.length - 1][0].toFixed(1)},${H}Z`).join("");
  const color = pct > 0 ? "var(--bull)" : pct < 0 ? "var(--bear)" : "var(--ink-soft)";
  const [first, last] = [series.points[0], series.points[series.points.length - 1]];
  return (
    <svg
      viewBox={`0 -3 ${W} ${H + 6}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`${name} in USD from ${shortDay(series.from)} to ${shortDay(series.to)}: ${usd(first.price)} to ${usd(last.price)}`}
      className="mt-2 block h-11 w-full"
    >
      <path d={area} fill={color} fillOpacity={0.08} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** The story page's side rail: per asset, its logo and name, its move since the story opened, and its price over that time. */
export function MoveCharts({ moves }: { moves: StoryMoveChart[] }) {
  return (
    <ul className="divide-y divide-line">
      {moves.map((m) => {
        const name = (
          <span className="flex min-w-0 items-center gap-2">
            {m.entity && <Avatar name={m.entity.name} image={m.entity.image} person={false} className="size-6 shrink-0 text-[9px]" />}
            <span className="truncate font-medium text-ink">{moveName(m)}</span>
          </span>
        );
        return (
          <li key={m.target} className="py-3 first:pt-1">
            <div className="flex items-center gap-3 text-[13.5px]">
              {m.entity ? (
                <EntityChip id={m.entity.id} name={m.entity.name} image={m.entity.image} person={false} href={entityHref({ id: m.entity.id, type: "asset" })} note={m.label ?? undefined}>
                  {name}
                </EntityChip>
              ) : name}
              <span className={`ml-auto shrink-0 font-semibold tabular-nums ${tone(m.pct_move)}`}>{formatMove(m.pct_move)}</span>
            </div>
            {m.series && <MoveChart series={m.series} name={moveName(m)} pct={m.pct_move} />}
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

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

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

const ACTIVITY: Record<Momentum, { label: string; badge: string; bar: string; icon: React.ReactNode }> = {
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

/** How busy the story is: a state badge and a week of daily claims; hovering gives the 24h counts that rank it. */
export function StoryPulse({ story: s }: { story: Pick<StoryRowView, "heat" | "heat_prev" | "today" | "yesterday" | "daily" | "day"> }) {
  const state = ACTIVITY[activityOf(s)];
  const title = `Last 24h: ${plural(s.today.sources, "source")}, ${plural(s.today.claims, "claim")}. The 24h before: ${plural(s.yesterday.sources, "source")}, ${plural(s.yesterday.claims, "claim")}. Bars: claims per day, last 7 days.`;
  return (
    <span className="inline-flex items-center gap-2" title={title}>
      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-[1px] text-[12px] font-medium ${state.badge}`}>
        {state.icon}
        {state.label}
      </span>
      <DailyBars daily={s.daily} bar={state.bar} />
    </span>
  );
}

const surname = (name: string) => name.trim().split(/\s+/).pop() ?? name;

/** The people heard in a story: faces, then names, and how many more. */
export function StoryVoices({ voices, people }: { voices: StoryVoice[]; people: number }) {
  if (!voices.length) return null;
  const more = people - voices.length;
  return (
    <span className="relative z-10 flex min-w-0 items-center gap-2">
      <span className="flex shrink-0 -space-x-1.5">
        {voices.map((v) => (
          <EntityChip key={v.id} id={v.id} name={v.name} image={v.image} person href={`/people/${encodeURIComponent(v.id)}`}>
            <Avatar name={v.name} image={v.image} className="size-6 text-[9px] ring-2 ring-bg" />
          </EntityChip>
        ))}
      </span>
      <span className="min-w-0 truncate text-ink-soft">
        {voices.map((v, i) => (
          <span key={v.id}>
            {i > 0 && ", "}
            <Link href={`/people/${encodeURIComponent(v.id)}`} className="hover:text-ink hover:underline">{voices.length > 2 ? surname(v.name) : v.name}</Link>
          </span>
        ))}
        {more > 0 && <span className="text-ink-faint"> +{more}</span>}
      </span>
    </span>
  );
}

/** What a story is about, each a tag that opens its topic page (where it can be tracked). */
export function StoryTags({ tags }: { tags: EntityRef[] }) {
  if (!tags.length) return null;
  return (
    <ul className="relative z-10 flex flex-wrap items-center gap-1.5">
      {tags.map((t) => (
        <li key={t.id}>
          <Link
            href={`/topics/${encodeURIComponent(t.id)}`}
            className="inline-flex items-center rounded-full bg-surface px-2 py-[1px] text-[12.5px] text-ink-soft transition-colors hover:bg-sunk hover:text-ink"
          >
            <span aria-hidden className="mr-0.5 text-ink-faint">#</span>
            {t.name}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Why a story is in Following, in the reader's words. */
function Reason({ reason }: { reason: FollowReason }) {
  const parts = [reason.followed && "Following directly", reason.about.length && `From ${reason.about.map((t) => t.name).join(", ")}`].filter(Boolean);
  return <p className="mt-1.5 text-[12.5px] text-accent">{parts.join(" · ")}</p>;
}

/**
 * One story in a list: its title and headline, who is talking and what about, how busy it is, and a follow. Market
 * moves trail, secondary. `why` says why it is in Following.
 */
export function StoryRow({ story: s, also, why = false }: { story: StoryRowView; also: string[]; why?: boolean }) {
  return (
    <article className="relative px-4 py-4 transition-colors first:rounded-t-xl last:rounded-b-xl hover:z-20 hover:bg-surface/50 focus-within:z-20 sm:px-6">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-[16.5px] leading-snug font-medium tracking-[-0.01em] text-ink">
            <Link href={`/stories/${s.id}`} className="after:absolute after:inset-0 hover:underline">{s.question || s.title}</Link>
          </h2>
          {s.headline && <p className="mt-1 line-clamp-2 max-w-[900px] text-[14.5px] leading-relaxed text-ink-soft">{s.headline}</p>}
          {why && s.reason && <Reason reason={s.reason} />}
        </div>
        <StoryFollowButton id={s.id} title={s.title} also={also} compact />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
        {s.latestAt && <time dateTime={s.latestAt} className="text-ink-soft">{formatAgo(s.latestAt, s.asOf ?? Date.now())}</time>}
        <StoryVoices voices={s.voices} people={s.people} />
        <span className="text-ink-faint tabular-nums">{plural(s.sources, "source")}</span>
        {s.moves.length > 0 && <details className="relative z-10 sm:ml-auto">
          <summary className="cursor-pointer text-accent">Market context</summary>
          <MoveChips moves={s.moves} />
        </details>}
      </div>
    </article>
  );
}

/** The cookie ids the reader follows each story by, so a merged story they followed shows followed on its survivor. */
export const followIds = (followed: FollowedStory[]) => new Map(followed.map((f) => [f.id, f.from]));

/** A list of stories in one ruled box. */
export function StoryRows({ stories, followed, why = false }: { stories: StoryRowView[]; followed: FollowedStory[]; why?: boolean }) {
  const ids = followIds(followed);
  return (
    <div className="divide-y divide-line rounded-xl border border-line bg-bg">
      {stories.map((s) => (
        <StoryRow key={s.id} story={s} also={ids.get(s.id) ?? []} why={why} />
      ))}
    </div>
  );
}

/** A rail card of stories: title, then who is talking. */
export function StoryRail({ title, stories, href = "/topics?list=trending" }: { title: string; stories: StoryRowView[]; href?: string }) {
  return (
    <Box className="px-5 pt-4 pb-4">
      <div className="flex items-baseline justify-between gap-3">
        <SubTitle>{title}</SubTitle>
        <Link href={href} className="shrink-0 text-[13px] font-medium text-accent hover:underline">All stories</Link>
      </div>
      {stories.length ? (
        <ul className="mt-1 divide-y divide-line">
          {stories.map((s) => (
            <li key={s.id} className="py-3 last:pb-0">
              <Link href={`/stories/${s.id}`} className="group block">
                <p className="line-clamp-2 text-[14.5px] leading-snug font-medium text-ink group-hover:underline">{s.title}</p>
                <p className="mt-0.5 truncate text-[13px] text-ink-soft">
                  {s.voices.length ? s.voices.map((v) => surname(v.name)).join(", ") : plural(s.sources, "source")}
                  {s.tags[0] && <span className="text-ink-faint"> · #{s.tags[0].name}</span>}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[14px] text-ink-soft">Nothing here yet.</p>
      )}
    </Box>
  );
}
