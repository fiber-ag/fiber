import Link from "next/link";
import type { Ticker } from "@/lib/coingecko";
import { KIND_LABEL, entityHref, formatAgo } from "@/lib/format";
import { events, stripCoins, tally, topStories, type Trend } from "@/lib/front";
import type { EntityType, SignalView } from "@/lib/types";
import { Avatar } from "./Avatar";
import { RailCards } from "./Column";
import { StoryImage } from "./StoryImage";

export const TREND_TOPIC: Record<EntityType, string> = { asset: "Crypto", org: "Companies", person: "People", topic: "Topics" };
export const tag = (e: { name: string; symbol: string | null }) => (e.symbol ? `$${e.symbol}` : e.name);
const claimCount = (n: number) => `${n} claim${n === 1 ? "" : "s"}`;

function Card({ title, children, more }: { title: string; children: React.ReactNode; more?: { href: string; label: string } }) {
  return (
    <section className="py-4">
      <header className="flex items-baseline justify-between px-6 pb-1">
        <h2 className="text-[15px] font-normal text-ink">{title}</h2>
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

/** Search submits to the home feed, so it works without script. */
export function SearchBox({ q }: { q: string | null }) {
  return (
    <form action="/" role="search" className="relative">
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
        className="h-10 w-full rounded-md border border-line bg-transparent pr-4 pl-11 text-[14px] text-ink placeholder:text-ink-faint focus:border-ink-faint focus:outline-none"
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

/** One topic row: its mark, its name and how many claims named it. */
function TopicRow({ trend: t }: { trend: Trend }) {
  const e = t.entity;
  return (
    <li>
      <Link href={entityHref(e)} className="flex items-center gap-3 px-6 py-2 transition-colors hover:bg-surface">
        <Avatar name={e.name} image={e.image} person={e.type === "person"} className="size-8 text-[11px]" />
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink">{tag(e)}</span>
        <span className="shrink-0 rounded-full bg-sunk px-2 py-0.5 text-[12px] font-medium text-ink-soft tabular-nums">{t.claims}</span>
      </Link>
    </li>
  );
}

/** What the day's claims are about, listed by topic: the most named coins, companies and people. */
export function Topics({ claims, per = 3 }: { claims: SignalView[]; per?: number }) {
  const all = tally(claims);
  const groups = (Object.keys(TREND_TOPIC) as EntityType[])
    .map((type) => ({ type, rows: all.filter((t) => t.entity.type === type).slice(0, per) }))
    .filter((g) => g.rows.length);
  if (!groups.length) return null;
  return (
    <Card title="Topics" more={{ href: "/companies", label: "Explore" }}>
      <div className="pb-2">
        {groups.map((g) => (
          <div key={g.type}>
            <p className="px-4 pt-2.5 pb-1 text-[11px] font-medium tracking-wider text-ink-faint uppercase">{TREND_TOPIC[g.type]}</p>
            <ul>
              {g.rows.map((t) => (
                <TopicRow key={t.entity.id} trend={t} />
              ))}
            </ul>
          </div>
        ))}
      </div>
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

/** Who and what the latest claims keep returning to, with the entity each trends with. */
export function WhatsHappening({ trends, more = true }: { trends: Trend[]; more?: boolean }) {
  if (!trends.length) return null;
  return (
    <Card title="What’s happening" more={more ? { href: "/companies", label: "See all" } : undefined}>
      <ul className="pb-1.5">
        {trends.map((t) => (
          <li key={t.entity.id}>
            <Link href={entityHref(t.entity)} className="block px-6 py-2 transition-colors hover:bg-surface">
              <p className="text-[12px] text-ink-faint">{TREND_TOPIC[t.entity.type]} · Trending</p>
              <p className="text-[14px] font-medium text-ink">{tag(t.entity)}</p>
              <p className="text-[12px] text-ink-faint">
                {claimCount(t.claims)}
                {t.with && <> · with {tag(t.with)}</>}
              </p>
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

/** The sidebar every reading page shares: search, the day's news, topics, events and the market. */
export function PageRail({
  claims,
  board,
  q = null,
  search = true,
  lead,
}: {
  claims: SignalView[];
  board: Ticker[];
  q?: string | null;
  search?: boolean;
  /** A section shown first in the rail, such as the claims timeline. */
  lead?: React.ReactNode;
}) {
  return (
    <>
      {search && (
        <div className="border-b border-line px-6 pt-6 pb-4">
          <SearchBox q={q} />
        </div>
      )}
      <RailCards>
        {lead}
        <TodaysNews stories={topStories(claims, 3)} />
        <Topics claims={claims} />
        <Events claims={claims} />
        <Markets tickers={stripCoins(board, 5)} />
      </RailCards>
    </>
  );
}
