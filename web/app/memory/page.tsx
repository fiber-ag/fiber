import Link from "next/link";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import { Box, Empty, SubTitle } from "@/components/Page";
import { PostTime } from "@/components/PostTime";
import { StatementGraph } from "@/components/StatementGraph";
import { TopicMenu } from "@/components/TopicMenu";
import { analogs, analogTopics, LISTED, MIN_SAMPLES, type Analogs, type Stance } from "@/lib/analogs";

export const dynamic = "force-dynamic";
export const metadata = { title: "Lookback · Fiber" };

const STANCE_FILL: Record<string, string> = { bullish: "var(--bull)", bearish: "var(--bear)", neutral: "var(--ink-faint)" };
const fill = (s: Stance) => STANCE_FILL[s ?? "neutral"];
const pct = (n: number | null | undefined) => (n == null ? "—" : `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(1)}%`);
const tone = (n: number | null | undefined) => (n == null || n === 0 ? "text-ink-soft" : n > 0 ? "text-bull" : "text-bear");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const WINDOW_LABEL = { "1h": "1 hour", "24h": "24 hours", "7d": "7 days" } as const;

/** Each past moment's recorded price move at 1h, 24h and 7d, with the median on top. Only recorded points are drawn. */
function AfterChart({ data }: { data: Analogs }) {
  const W = 720, H = 300, L = 52, R = 20, T = 14, B = 30;
  // A window nobody has a recorded move for would be an empty column.
  const shown = data.outcomes.filter((o) => o.n > 0);
  const paths = data.moments.map((m) => ({ id: m.id, pts: [[0, 0], ...shown.flatMap((o, i) => (m.moves[o.window] == null ? [] : [[i + 1, m.moves[o.window]!]]))] })).filter((p) => p.pts.length > 1);
  const mids = [[0, 0], ...shown.flatMap((o, i) => (o.n >= MIN_SAMPLES && o.median != null ? [[i + 1, o.median]] : []))];
  const top = Math.max(2, ...paths.flatMap((p) => p.pts.map((q) => Math.abs(q[1]))));
  const x = (i: number) => L + (i / shown.length) * (W - L - R);
  const y = (v: number) => T + ((top - v) / (2 * top)) * (H - T - B);
  const d = (pts: number[][]) => pts.map((q, i) => `${i ? "L" : "M"}${x(q[0]).toFixed(1)} ${y(q[1]).toFixed(1)}`).join(" ");
  if (!paths.length) return <Empty>No recorded price moves after these moments yet.</Empty>;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img" aria-label="Price move after each past moment">
      {[top, top / 2, 0, -top / 2, -top].map((v) => (
        <g key={v}>
          <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeDasharray={v === 0 ? undefined : "3 4"} />
          <text x={L - 8} y={y(v) + 4} textAnchor="end" fontSize={12} fill="var(--ink-soft)">{pct(v)}</text>
        </g>
      ))}
      {["Statement", ...shown.map((o) => `+${o.window}`)].map((label, i) => (
        <text key={label} x={x(i)} y={H - 10} textAnchor={i === 0 ? "start" : i === shown.length ? "end" : "middle"} fontSize={12} fill="var(--ink-soft)">{label}</text>
      ))}
      {paths.map((p) => <path key={p.id} d={d(p.pts)} fill="none" stroke="var(--ink-faint)" strokeWidth={1.5} opacity={0.45} />)}
      {mids.length > 1 && <path d={d(mids)} fill="none" stroke="var(--accent)" strokeWidth={3.5} strokeLinejoin="round" />}
      {mids.slice(1).map((q) => <circle key={q[0]} cx={x(q[0])} cy={y(q[1])} r={5} fill="var(--accent)" stroke="var(--bg)" strokeWidth={2} />)}
    </svg>
  );
}

/** One headline figure of the summary row. */
function Stat({ label, value, note, className = "text-ink" }: { label: string; value: React.ReactNode; note: React.ReactNode; className?: string }) {
  return (
    <div className="min-w-0 bg-bg px-4 py-4 sm:px-5">
      <dt className="text-xs font-medium text-ink-soft">{label}</dt>
      <dd className={`mt-1.5 truncate text-[26px] leading-none font-semibold tracking-tight tabular-nums ${className}`}>{value}</dd>
      <dd className="mt-2 text-[12.5px] leading-snug text-ink-soft">{note}</dd>
    </div>
  );
}

export default async function MemoryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [sp, topics] = await Promise.all([searchParams, analogTopics()]);
  const picked = typeof sp.topic === "string" ? sp.topic : topics[0]?.id;
  const topic = topics.find((t) => t.id === picked);
  const data = picked ? await analogs(picked) : null;
  const name = topic?.name ?? picked?.replace(/^[a-z]+:/, "") ?? "";
  const stances = data ? (["bullish", "bearish", "neutral"] as const).map((s) => [s, data.stances[s]] as const) : [];
  const leaning = stances.reduce((n, [, c]) => n + c, 0);
  const top = data?.moments[0];
  // The headline windows: the longer ones, which past days actually have.
  const after = data?.outcomes.filter((o) => o.window !== "1h" || o.n >= MIN_SAMPLES).slice(-2) ?? [];

  return (
    <div className="mx-auto max-w-[1152px]">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div>
          <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.03em] text-ink sm:text-[32px]">Lookback</h1>
          <p className="mt-1 text-[15px] text-ink-soft">Who said something like this before, and what did the price do after?</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <CoinGeckoCredit />
          <TopicMenu topics={topics} picked={picked} />
        </div>
      </div>

      {!data || !top ? (
        <Empty className="mt-6">Not enough statements about {name || "this topic"} to compare yet.</Empty>
      ) : (
        <div className="mt-5 space-y-6">
          <Box>
            <dl className="grid grid-cols-2 gap-px bg-line lg:grid-cols-4">
              <Stat label={data.recent ? "Said in the past 7 days" : "Latest statements"} value={data.said.toLocaleString("en-US")} note={
                leaning ? (
                  <>
                    <span className="flex h-1.5 overflow-hidden rounded-full bg-sunk" role="img" aria-label={stances.map(([s, n]) => `${n} ${s}`).join(", ")}>
                      {stances.map(([s, n]) => <i key={s} style={{ width: `${(n / leaning) * 100}%`, background: STANCE_FILL[s] }} />)}
                    </span>
                    <span className="mt-1.5 block">{stances.filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`).join(" · ")}</span>
                  </>
                ) : "No stance recorded"
              } />
              <Stat label="Closest past day" value={day(top.at).replace(/, \d{4}$/, "")} note={<>{Math.round(top.similarity * 100)}% match · {top.speaker?.name ?? "reported"}</>} />
              {after.map((o) => (
                <Stat key={o.window} label={`${WINDOW_LABEL[o.window]} after similar days`}
                  value={o.n >= MIN_SAMPLES ? pct(o.median) : "—"} className={o.n >= MIN_SAMPLES ? tone(o.median) : "text-ink-faint"}
                  note={o.n >= MIN_SAMPLES ? <>median · {Math.round(o.positive! * 100)}% of {o.n} days rose</> : <>{o.n} of {MIN_SAMPLES} days needed</>} />
              ))}
            </dl>
          </Box>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
            <Box className="flex flex-col">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line px-5 py-3">
                <SubTitle>{name} statements, linked by meaning</SubTitle>
                <p className="text-[13px] text-ink-soft">Drag, scroll to zoom, click to open</p>
              </div>
              <StatementGraph key={picked} graph={data.graph} labels={LISTED} />
              <ul className="flex flex-wrap gap-x-5 gap-y-1.5 border-t border-line px-5 py-3 text-[12.5px] text-ink-soft">
                <li className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-accent" />Said {data.recent ? "this week" : "most recently"}</li>
                <li className="flex items-center gap-1.5"><i className="grid size-4 place-items-center rounded-full border-2 border-ink-faint text-[9px] font-semibold not-italic text-ink">1</i>Closest past day</li>
                <li className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-bull" />Bullish</li>
                <li className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-bear" />Bearish</li>
                <li className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-ink-faint" />Neutral</li>
                <li className="ml-auto">{data.graph.nodes.length.toLocaleString("en-US")} of {data.graph.of.toLocaleString("en-US")} shown</li>
              </ul>
            </Box>

            <Box className="flex flex-col xl:h-[736px]">
              <div className="border-b border-line px-5 py-3">
                <SubTitle>Closest past days</SubTitle>
                <p className="mt-0.5 text-[13px] text-ink-soft">One statement per day, most like the talk now</p>
              </div>
              <ol className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
                {data.moments.slice(0, LISTED).map((m, i) => (
                  <li key={m.id}>
                    <Link href={`/claims/${m.id}`} className="group flex gap-3 px-5 py-3 hover:bg-surface">
                      <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border-2 text-[11px] font-semibold" style={{ borderColor: fill(m.stance) }}>{i + 1}</span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline justify-between gap-3 text-[12.5px] text-ink-soft">
                          <span className="truncate"><strong className="font-medium text-ink">{day(m.at).replace(/, \d{4}$/, "")}</strong> · {m.speaker?.name ?? "Reported"}</span>
                          <span className="shrink-0 font-medium text-ink tabular-nums">{Math.round(m.similarity * 100)}%</span>
                        </span>
                        <span className="mt-0.5 line-clamp-2 text-[13.5px] leading-snug text-ink group-hover:text-accent">{m.statement}</span>
                        <span className="mt-1 flex gap-4 text-xs text-ink-soft tabular-nums">
                          {(["24h", "7d"] as const).map((w) => <span key={w}>+{w} <b className={`font-medium ${tone(m.moves[w])}`}>{pct(m.moves[w])}</b></span>)}
                          {m.also > 0 && <span className="ml-auto">+{m.also} that day</span>}
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ol>
            </Box>
          </div>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
            <Box>
              <div className="border-b border-line px-5 py-3">
                <SubTitle>What {name} did after</SubTitle>
                <p className="mt-0.5 text-[13px] text-ink-soft">
                  Recorded price move after each of the {data.moments.length} closest past days (grey) and their median (blue). A record, not a forecast.
                </p>
              </div>
              <div className="p-4"><AfterChart data={data} /></div>
            </Box>

            <Box className="flex flex-col">
              <div className="border-b border-line px-5 py-3"><SubTitle>What people are saying now</SubTitle></div>
              <ul className="divide-y divide-line">
                {data.now.slice(0, 4).map((c) => (
                  <li key={c.id}>
                    <Link href={`/claims/${c.id}`} className="group block px-5 py-3 hover:bg-surface">
                      <span className="block text-[12.5px] text-ink-soft"><strong className="font-medium text-ink">{c.speaker?.name ?? "Reported"}</strong> · <PostTime at={c.at} /></span>
                      <span className="mt-0.5 line-clamp-2 text-[13.5px] leading-snug text-ink group-hover:text-accent">{c.statement}</span>
                    </Link>
                  </li>
                ))}
              </ul>
              <Link href={`/topics/${encodeURIComponent(picked!)}?tab=latest`} className="mt-auto border-t border-line px-5 py-3 text-[13px] font-medium text-accent hover:underline">All {name} statements →</Link>
            </Box>
          </div>

          <details className="text-[12.5px] leading-relaxed text-ink-soft">
            <summary className="cursor-pointer font-medium text-accent">How this works</summary>
            <p className="mt-2 max-w-3xl">
              Each statement is turned into a vector of its meaning. &ldquo;Now&rdquo; is the average of {data.recent ? "this week's" : "the latest"} statements, and a past
              day&apos;s match is how close its nearest statement sits to that average. Only days before the current statements are compared, and a move is shown
              only once its window has fully passed; figures need {MIN_SAMPLES} days before a median is shown. On the graph a line joins a statement to the two most
              like it, so clusters are groups of statements saying much the same thing.
              {data.embedded < 1 && <> {Math.round((1 - data.embedded) * 100)}% of statements are not yet indexed and are left out.</>}
            </p>
          </details>
        </div>
      )}
    </div>
  );
}
