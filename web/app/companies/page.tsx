import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { ClaimItem } from "@/components/ClaimItem";
import { Column, Tabs } from "@/components/Column";
import { PageRail, SearchBox, TREND_TOPIC, TodaysNews, tag } from "@/components/Rail";
import { marketBoard, type Ticker } from "@/lib/coingecko";
import { entityHref } from "@/lib/format";
import { tally, topStories, trending, type Trend } from "@/lib/front";
import { signalsInWindow } from "@/lib/queries";

export const dynamic = "force-dynamic";

const TABS = { trending: "Trending", crypto: "Crypto", companies: "Companies" } as const;
type TabId = keyof typeof TABS;

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: n < 1 ? 4 : 6 });
const claims = (n: number) => `${n} claim${n === 1 ? "" : "s"}`;

function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="px-4 pt-4 pb-2 text-[20px] font-extrabold tracking-tight text-ink">{children}</h2>;
}

/** X's numbered trend line: rank and topic, the name, then the count and what it trends with. */
function TrendRow({ trend: t, rank }: { trend: Trend; rank: number }) {
  return (
    <li>
      <Link href={entityHref(t.entity)} className="block px-4 py-3 transition-colors hover:bg-surface">
        <p className="text-[13px] text-ink-faint">
          {rank} · {TREND_TOPIC[t.entity.type]} · Trending
        </p>
        <p className="text-[15px] font-bold text-ink">{tag(t.entity)}</p>
        <p className="text-[13px] text-ink-faint">
          {claims(t.claims)}
          {t.with && (
            <>
              {" "}
              · with <span className="text-accent">{tag(t.with)}</span>
            </>
          )}
        </p>
      </Link>
    </li>
  );
}

/** A coin or company talked about today: who it is, its newest claim, and for coins what the price is doing. */
function TalkRow({ trend: t, ticker }: { trend: Trend; ticker?: Ticker }) {
  const e = t.entity;
  const role = e.roles[0];
  const subtitle = e.type === "asset" ? (ticker?.name ?? e.name) : role ? `${role.title}${role.org ? ` · ${role.org}` : ""}` : e.headline;
  return (
    <li>
      <Link href={entityHref(e)} className="flex gap-3 px-4 py-3 transition-colors hover:bg-surface">
        <Avatar name={e.name} image={e.image ?? ticker?.image ?? null} person={false} className="size-11 text-[14px]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-[15px] leading-5 font-bold text-ink">{e.type === "asset" ? tag(e) : e.name}</p>
              {subtitle && <p className="truncate text-[14px] text-ink-faint">{subtitle}</p>}
            </div>
            {ticker && (
              <div className="shrink-0 text-right tabular-nums">
                <p className="text-[15px] font-medium text-ink">{usd(ticker.price)}</p>
                {ticker.change24h !== null && (
                  <p className={`text-[13px] font-medium ${ticker.change24h >= 0 ? "text-bull" : "text-bear"}`}>
                    {ticker.change24h >= 0 ? "+" : "−"}
                    {Math.abs(ticker.change24h).toFixed(2)}%
                  </p>
                )}
              </div>
            )}
          </div>
          <p className="mt-1 line-clamp-2 text-[15px] leading-snug text-ink">{t.latest.statement}</p>
          <p className="mt-1 text-[13px] text-ink-faint">
            {claims(t.claims)} today
            {t.with && <> · with {tag(t.with)}</>}
          </p>
        </div>
      </Link>
    </li>
  );
}

function Empty() {
  return <p className="py-16 text-center text-ink-soft">Nothing talked about in the last 24 hours.</p>;
}

/**
 * What the world is talking about, X's Explore: today's trends with the day's biggest claims under them, then the
 * coins (with their price) and the companies the claims of the last 24 hours keep naming.
 */
export default async function ExplorePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).tab;
  const tab: TabId = raw === "crypto" || raw === "companies" ? raw : "trending";
  const [day, board] = await Promise.all([signalsInWindow(), marketBoard().catch(() => [])]);
  const prices = new Map(board.map((t) => [`cg:${t.id}`, t]));
  const talk = tally(day);
  const tabs = (Object.keys(TABS) as TabId[]).map((id) => ({
    href: id === "trending" ? "/companies" : `/companies?tab=${id}`,
    label: TABS[id],
    on: id === tab,
  }));

  let body: React.ReactNode;
  if (tab === "trending") {
    const trends = trending(day, 10);
    body = (
      <>
        <div className="px-4 pt-3 lg:hidden">
          <TodaysNews stories={topStories(day, 3)} />
        </div>
        {trends.length ? (
          <ol className="py-1">
            {trends.map((t, i) => (
              <TrendRow key={t.entity.id} trend={t} rank={i + 1} />
            ))}
          </ol>
        ) : (
          <Empty />
        )}
        <div className="border-t border-line">
          <Heading>Popular today</Heading>
          <div className="divide-y divide-line">
            {topStories(day, 5).map((s) => (
              <ClaimItem key={s.id} signal={s} />
            ))}
          </div>
        </div>
      </>
    );
  } else {
    const type = tab === "crypto" ? "asset" : "org";
    const rows = talk.filter((t) => t.entity.type === type);
    body = rows.length ? (
      <ul className="divide-y divide-line">
        {rows.map((t) => (
          <TalkRow key={t.entity.id} trend={t} ticker={prices.get(t.entity.id)} />
        ))}
      </ul>
    ) : (
      <Empty />
    );
  }

  return (
    <Column
      header={
        <>
          <div className="px-4 pt-2 pb-1">
            <SearchBox q={null} />
          </div>
          <Tabs tabs={tabs} label="Explore" />
        </>
      }
      rail={<PageRail day={day} board={board} search={false} />}
    >
      {body}
    </Column>
  );
}
