import Link from "next/link";
import { marketBoard, type Ticker } from "@/lib/coingecko";
import { KIND_LABEL, entityHref, formatAgo } from "@/lib/format";
import { events, topStories } from "@/lib/front";
import { heating, leans, movers, type Heat, type Lean, type Mover } from "@/lib/rail";
import type { EntityType, SignalView } from "@/lib/types";
import { Avatar } from "./Avatar";
import { RailCards } from "./Column";
import { StoryImage } from "./StoryImage";
import { BENCHMARK, formatMove } from "./StoryRow";

export const TREND_TOPIC: Record<EntityType, string> = { asset: "Crypto", org: "Companies", person: "People", topic: "Topics" };
export const tag = (e: { name: string; symbol: string | null }) => (e.symbol ? `$${e.symbol}` : e.name);

function Card({ title, hint, children, more }: { title: string; hint?: string; children: React.ReactNode; more?: { href: string; label: string } }) {
  return (
    <section className="py-4">
      <header className="relative flex items-baseline justify-between px-6 pb-1">
        <h2 className="flex items-center gap-1.5 text-[15px] font-normal text-ink">
          {title}
          {hint && (
            <span aria-label={hint} tabIndex={0} className="group/hint text-ink-faint hover:text-ink focus:text-ink focus:outline-none">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} className="size-[13px]" aria-hidden>
                <circle cx="8" cy="8" r="6.5" />
                <path d="M8 7.2v3.8M8 5h.01" strokeLinecap="round" />
              </svg>
              <span
                aria-hidden
                className="pointer-events-none absolute inset-x-6 top-full z-10 mt-1 rounded-md bg-ink px-3 py-2 text-[12px] leading-snug text-canvas opacity-0 shadow-lg transition-opacity duration-100 group-hover/hint:opacity-100 group-focus/hint:opacity-100"
              >
                {hint}
              </span>
            </span>
          )}
        </h2>
        {more && (
          <Link href={more.href} className="text-[13px] text-ink-faint underline decoration-line underline-offset-2 hover:text-ink">
            {more.label}
          </Link>
        )}
      </header>
      {children}
    </section>
  );
}

/** Search submits to the search page, so it works without script. */
export function SearchBox({ q }: { q: string | null }) {
  return (
    <form action="/search" role="search" className="relative">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="pointer-events-none absolute top-1/2 left-4 size-[18px] -translate-y-1/2 text-ink-faint" aria-hidden>
        <path d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm9 16-4-4" />
      </svg>
      <input
        key={q ?? ""}
        type="search"
        name="q"
        defaultValue={q ?? ""}
        placeholder="Search claims, people, tokens"
        aria-label="Search claims, quotes and names"
        className="h-10 w-full rounded-md border border-line bg-bg pr-4 pl-11 text-[14px] text-ink placeholder:text-ink-faint focus:border-ink-faint focus:outline-none"
      />
    </form>
  );
}

/** The day's biggest claims, the first thing the sidebar shows. */
export function TodaysNews({ stories }: { stories: SignalView[] }) {
  if (!stories.length) return null;
  const now = Date.now();
  return (
    <Card title="Today’s News">
      <ul className="pb-1.5">
        {stories.map((s) => {
          const sources = s.alsoReportedBy.length + 1;
          return (
            <li key={s.id}>
              <Link href={`/signals/${s.id}`} className="flex gap-3 px-6 py-2.5 transition-colors hover:bg-surface">
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-[14px] leading-5 font-medium text-ink">{s.statement}</p>
                  <p className="mt-1 text-[12px] text-ink-faint" suppressHydrationWarning>
                    {formatAgo(s.at, now)} · {KIND_LABEL[s.kind]} · {sources} source{sources === 1 ? "" : "s"}
                  </p>
                </div>
                {s.image && <StoryImage src={s.image} className="size-14 shrink-0 rounded-xl" />}
              </Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

const day = (iso: string, opt: Intl.DateTimeFormatOptions) => new Date(iso).toLocaleString("en-US", { ...opt, timeZone: "UTC" });

/** The day's events: announcements and roadmap dates, each under a calendar tile of the day it was reported. */
export function Events({ claims, n = 4 }: { claims: SignalView[]; n?: number }) {
  // Today's News sits above with the same major claims; leave its stories out so the cards don't repeat.
  const news = new Set(topStories(claims, 3).map((s) => s.id));
  const rows = events(claims.filter((c) => !news.has(c.id)), n);
  if (!rows.length) return null;
  return (
    <Card title="Events">
      <ul className="pb-1.5">
        {rows.map((s) => (
          <li key={s.id}>
            <Link href={`/signals/${s.id}`} className="flex gap-3 px-6 py-2.5 transition-colors hover:bg-surface">
              <div className="flex w-11 shrink-0 flex-col items-center rounded-xl border border-line py-1 leading-none">
                <span className="text-[10px] font-medium tracking-wider text-bear uppercase">{day(s.at, { month: "short" })}</span>
                <span className="mt-0.5 text-[17px] font-medium text-ink tabular-nums">{day(s.at, { day: "numeric" })}</span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 text-[14px] leading-5 font-medium text-ink">{s.statement}</p>
                <p className="mt-0.5 truncate text-[12px] text-ink-faint">
                  {s.speaker.name} · {KIND_LABEL[s.kind]}
                  {s.major && <span className="font-medium text-accent"> · Major</span>}
                </p>
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: n < 1 ? 4 : 6 });

/** Top coins by market cap with their 24h move, from CoinGecko. */
export function Markets({ tickers }: { tickers: Ticker[] }) {
  if (!tickers.length) return null;
  return (
    <Card title="Markets" more={{ href: "/companies?tab=crypto", label: "All coins" }}>
      <ul className="pb-2">
        {tickers.map((t) => (
          <li key={t.id} className="flex items-center gap-3 px-6 py-1.5 text-[14px] tabular-nums">
            {t.image ? <img src={t.image} alt="" className="size-7 rounded-full" loading="lazy" /> : <span className="size-7 rounded-full bg-sunk" />}
            <div className="min-w-0 flex-1">
              <p className="font-medium text-ink">{t.symbol}</p>
              <p className="truncate text-[12px] text-ink-faint">{t.name}</p>
            </div>
            <div className="text-right">
              <p className="font-medium text-ink">{usd(t.price)}</p>
              {t.change24h !== null && (
                <p className={`text-[12px] font-medium ${t.change24h >= 0 ? "text-bull" : "text-bear"}`}>
                  {t.change24h >= 0 ? "+" : "−"}
                  {Math.abs(t.change24h).toFixed(2)}%
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const tone = (v: number) => (v > 0 ? "text-bull" : v < 0 ? "text-bear" : "text-ink-soft");
const STRIP = ["BTC", "ETH", "SOL"];

/** The market in one row: context for the claims below it, not content of its own. */
function MarketStrip({ tickers }: { tickers: Ticker[] }) {
  const rows = STRIP.flatMap((s) => tickers.find((t) => t.symbol === s) ?? []);
  if (!rows.length) return null;
  return (
    <Link href="/companies?tab=crypto" className="grid grid-cols-3 divide-x divide-line px-3 py-3 transition-colors hover:bg-surface" aria-label="All coins">
      {rows.map((t) => (
        <div key={t.id} className="px-3 tabular-nums">
          <p className="text-[12px] text-ink-faint">{t.symbol}</p>
          <p className="text-[14px] font-medium text-ink">{usd(t.price)}</p>
          {t.change24h !== null && <p className={`text-[12px] font-medium ${tone(t.change24h)}`}>{formatMove(t.change24h)}</p>}
        </div>
      ))}
    </Link>
  );
}

/** Claims followed by a token outmoving its benchmark: the answer to "did this matter?". */
function Movers({ rows }: { rows: Mover[] }) {
  if (!rows.length) return null;
  return (
    <Card title="Moves after claims" hint="Tokens that moved more than the market in the 24h after a claim named them.">
      <ul className="pb-1.5">
        {rows.map((m) => {
          const name = m.token?.symbol ?? m.label;
          return (
            <li key={m.claimId}>
              <Link href={`/claims/${m.claimId}`} className="block px-6 py-2.5 transition-colors hover:bg-surface">
                <div className="flex items-center gap-2 tabular-nums">
                  <Avatar name={m.token?.name ?? m.label} image={m.token?.image ?? null} person={false} className="size-5 text-[9px]" />
                  <span className="text-[14px] font-medium text-ink">{name}</span>
                  <span className={`text-[14px] font-medium ${tone(m.pct)}`}>{formatMove(m.pct)}</span>
                  <span className="ml-auto text-[12px] text-ink-faint">
                    {BENCHMARK[m.benchmark] ?? m.benchmark} {formatMove(m.benchmarkPct)}
                  </span>
                </div>
                <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-ink-soft">
                  {m.speaker && <span className="text-ink">{m.speaker}: </span>}
                  {m.statement}
                </p>
              </Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** Where this week's claims took a side: the bullish share as a bar, so a lopsided or split token reads at a glance. */
function BullBear({ rows }: { rows: Lean[] }) {
  if (!rows.length) return null;
  return (
    <Card title="Bull vs bear" hint="How this week's claims lean on each token, from what Fiber pulled out of news, broadcasts and posts.">
      <ul className="pb-1.5">
        {rows.map(({ entity: e, bullish, bearish }) => {
          const bull = Math.round((bullish / (bullish + bearish)) * 100);
          return (
            <li key={e.id}>
              <Link href={entityHref(e)} className="block px-6 py-2 transition-colors hover:bg-surface">
                <div className="flex items-center gap-2 text-[14px] tabular-nums">
                  <Avatar name={e.name} image={e.image} person={e.type === "person"} className="size-5 text-[9px]" />
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">{tag(e)}</span>
                  <span className="text-[12px] text-ink-faint">{bullish + bearish} claims</span>
                </div>
                <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-bear/70" role="img" aria-label={`${bull}% bullish, ${100 - bull}% bearish`}>
                  <div className="bg-bull" style={{ width: `${bull}%` }} />
                </div>
                <div className="mt-1 flex justify-between text-[12px] tabular-nums">
                  <span className="text-bull">{bull}% bull</span>
                  <span className="text-bear">{100 - bull}% bear</span>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** Who and what takes a bigger share of today's claims than usual. */
function Heating({ rows }: { rows: Heat[] }) {
  if (!rows.length) return null;
  return (
    <Card title="Heating up" hint="Talked about far more today than over the past week." more={{ href: "/companies?tab=trending", label: "Explore" }}>
      <ul className="pb-1.5">
        {rows.map(({ entity: e, today, before, ratio }) => (
          <li key={e.id}>
            <Link href={entityHref(e)} className="flex items-center gap-3 px-6 py-2 transition-colors hover:bg-surface">
              <Avatar name={e.name} image={e.image} person={e.type === "person"} className="size-8 text-[11px]" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[14px] font-medium text-ink">{tag(e)}</p>
                <p className="text-[12px] text-ink-faint">{today} claims today</p>
              </div>
              <span className="shrink-0 rounded-full bg-sunk px-2 py-0.5 text-[12px] font-medium text-ink-soft tabular-nums">
                {before === 0 ? "New" : `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}× usual`}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** The sidebar every reading page shares: search, the market, then what only Fiber can tell: moves, leans, heat. */
export async function PageRail({ q = null, search = true }: { q?: string | null; search?: boolean }) {
  const [board, moved, lean, heat] = await Promise.all([marketBoard().catch(() => []), movers(), leans(), heating()]);
  return (
    <>
      {search && (
        <div className="border-b border-line px-6 pt-6 pb-4">
          <SearchBox q={q} />
        </div>
      )}
      <RailCards>
        <MarketStrip tickers={board} />
        <Movers rows={moved} />
        <BullBear rows={lean} />
        <Heating rows={heat} />
      </RailCards>
    </>
  );
}
