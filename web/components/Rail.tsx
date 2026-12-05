import Link from "next/link";
import type { Ticker } from "@/lib/coingecko";
import { KIND_LABEL, entityHref, formatAgo } from "@/lib/format";
import { stripCoins, topStories, type Trend } from "@/lib/front";
import type { EntityType, SignalView } from "@/lib/types";
import { RailCards } from "./Column";
import { StoryImage } from "./StoryImage";

export const TREND_TOPIC: Record<EntityType, string> = { asset: "Crypto", org: "Companies", person: "People" };
export const tag = (e: { name: string; symbol: string | null }) => (e.symbol ? `$${e.symbol}` : e.name);

function Card({ title, children, more }: { title: string; children: React.ReactNode; more?: { href: string; label: string } }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-line">
      <h2 className="px-4 pt-3 pb-1 text-[20px] font-extrabold tracking-tight text-ink">{title}</h2>
      {children}
      {more && (
        <Link href={more.href} className="block px-4 py-3 text-[15px] text-accent transition-colors hover:bg-surface">
          {more.label}
        </Link>
      )}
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
        className="h-11 w-full rounded-full border border-transparent bg-sunk pr-4 pl-11 text-[15px] text-ink placeholder:text-ink-faint focus:border-accent focus:bg-bg focus:outline-none"
      />
    </form>
  );
}

/** The day's biggest claims, the way X's "Today's News" opens the sidebar. */
export function TodaysNews({ stories }: { stories: SignalView[] }) {
  if (!stories.length) return null;
  const now = Date.now();
  return (
    <Card title="Today’s News">
      <ul className="pb-1">
        {stories.map((s) => {
          const sources = s.alsoReportedBy.length + 1;
          return (
            <li key={s.id}>
              <Link href={`/signals/${s.id}`} className="flex gap-3 px-4 py-3 transition-colors hover:bg-surface">
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-[15px] leading-5 font-bold text-ink">{s.statement}</p>
                  <p className="mt-1 text-[13px] text-ink-faint" suppressHydrationWarning>
                    {formatAgo(s.at, now)} · {KIND_LABEL[s.kind]} · {sources} source{sources === 1 ? "" : "s"}
                  </p>
                </div>
                {s.image && <StoryImage src={s.image} className="size-[68px] shrink-0 rounded-xl" />}
              </Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** Who and what the latest claims keep returning to. */
export function WhatsHappening({ trends, more = true }: { trends: Trend[]; more?: boolean }) {
  if (!trends.length) return null;
  return (
    <Card title="What’s happening" more={more ? { href: "/companies", label: "Show more" } : undefined}>
      <ul>
        {trends.map((t) => (
          <li key={t.entity.id}>
            <Link href={entityHref(t.entity)} className="block px-4 py-3 transition-colors hover:bg-surface">
              <p className="text-[13px] text-ink-faint">{TREND_TOPIC[t.entity.type]} · Trending</p>
              <p className="text-[15px] font-bold text-ink">{tag(t.entity)}</p>
              <p className="text-[13px] text-ink-faint">
                {t.claims} claims
                {t.with && (
                  <>
                    {" "}
                    · with <span className="text-accent">{tag(t.with)}</span>
                  </>
                )}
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
    <Card title="Markets">
      <ul className="pb-2">
        {tickers.map((t) => (
          <li key={t.id} className="flex items-center gap-3 px-4 py-2 text-[15px] tabular-nums">
            {t.image ? <img src={t.image} alt="" className="size-8 rounded-full" loading="lazy" /> : <span className="size-8 rounded-full bg-sunk" />}
            <div className="min-w-0 flex-1">
              <p className="font-bold text-ink">{t.symbol}</p>
              <p className="truncate text-[13px] text-ink-faint">{t.name}</p>
            </div>
            <div className="text-right">
              <p className="font-medium text-ink">{usd(t.price)}</p>
              {t.change24h !== null && (
                <p className={`text-[13px] font-medium ${t.change24h >= 0 ? "text-bull" : "text-bear"}`}>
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

/** The sidebar of pages that are not the home timeline: search, the day's news and the market. */
export function PageRail({ day, board, search = true }: { day: SignalView[]; board: Ticker[]; search?: boolean }) {
  return (
    <>
      {search && <SearchBox q={null} />}
      <RailCards>
        <TodaysNews stories={topStories(day, 3)} />
        <Markets tickers={stripCoins(board, 5)} />
      </RailCards>
    </>
  );
}
