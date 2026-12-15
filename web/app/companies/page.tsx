import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { redirect } from "next/navigation";
import { ClaimItem } from "@/components/ClaimItem";
import { Panel, Tabs } from "@/components/Column";
import { SPLIT } from "@/components/Page";
import { TopicsNav, TopicsRail } from "@/components/TopicsNav";
import { Events, Markets, TREND_TOPIC, TodaysNews, tag } from "@/components/Rail";
import { marketBoard, type Ticker } from "@/lib/coingecko";
import { entityHref } from "@/lib/format";
import { stripCoins, tally, topStories, trending, type Trend } from "@/lib/front";
import { signalsInWindow } from "@/lib/queries";

export const dynamic = "force-dynamic";

const TABS = { trending: "All", crypto: "Crypto", companies: "Companies" } as const;
type TabId = keyof typeof TABS;

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: n < 1 ? 4 : 6 });
const claims = (n: number) => `${n} claim${n === 1 ? "" : "s"}`;

function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="px-1 pt-6 pb-3 text-[16px] font-medium tracking-[-0.01em] text-ink">{children}</h2>;
}

/** X's numbered trend line: rank and topic, the name, then the count and what it trends with. */
function TrendRow({ trend: t, rank }: { trend: Trend; rank: number }) {
  return (
    <li>
      <Link href={entityHref(t.entity)} className="flex items-center gap-4 px-4 py-3 transition-colors hover:bg-surface">
        <span className="w-6 shrink-0 text-center text-[17px] font-medium text-ink-faint tabular-nums">{rank}</span>
        <Avatar name={t.entity.name} image={t.entity.image} person={t.entity.type === "person"} className="size-10 text-[13px]" />
        <div className="min-w-0 flex-1">
          <p className="text-[12px] text-ink-faint">{TREND_TOPIC[t.entity.type]} · Trending</p>
          <p className="truncate text-[15px] font-semibold text-ink">{tag(t.entity)}</p>
          <p className="text-[13px] text-ink-faint">
            {claims(t.claims)}
            {t.with && (
              <>
                {" "}
                · with <span className="text-accent">{tag(t.with)}</span>
              </>
            )}
          </p>
        </div>
      </Link>
      {t.entity.type !== "person" && (
        <Link href={`/topics/${encodeURIComponent(t.entity.id)}`} className="mb-3 ml-4 inline-block text-sm text-accent hover:underline">
          {t.entity.name} discussion →
        </Link>
      )}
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
              <p className="truncate text-[15px] leading-5 font-semibold text-ink">{e.type === "asset" ? tag(e) : e.name}</p>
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
      {t.entity.type !== "person" && (
        <Link href={`/topics/${encodeURIComponent(t.entity.id)}`} className="mb-3 ml-4 inline-block text-sm text-accent hover:underline">
          {t.entity.name} discussion →
        </Link>
      )}
    </li>
  );
}

function Empty() {
  return <p className="py-10 text-center text-[15px] text-ink-soft">Nothing talked about in the last 24 hours.</p>;
}

/**
 * Topics, Trending (the old Explore): today's trends with the day's biggest claims under them, then the
 * coins (with their price) and the companies the claims of the last 24 hours keep naming.
 */
export default async function ExplorePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { tab: raw, q, page } = await searchParams;
  if (!raw || raw === "companies") {
    const params = new URLSearchParams({ view: "companies" });
    if (typeof q === "string") params.set("q", q);
    if (typeof page === "string") params.set("page", page);
    redirect(`/solana?${params}`);
  }
  const tab: TabId = raw === "crypto" ? raw : "trending";
  const [day, board] = await Promise.all([signalsInWindow(), marketBoard().catch(() => [])]);
  const prices = new Map(board.map((t) => [`cg:${t.id}`, t]));
  const talk = tally(day);
  const tabs = (Object.keys(TABS) as TabId[]).map((id) => ({
    href: `/companies?tab=${id}`,
    label: TABS[id],
    on: id === tab,
  }));

  let body: React.ReactNode;
  if (tab === "trending") {
    const trends = trending(day, 10);
    body = (
      <>
        <Panel>
          {trends.length ? (
            <ol className="divide-y divide-line">
              {trends.map((t, i) => (
                <TrendRow key={t.entity.id} trend={t} rank={i + 1} />
              ))}
            </ol>
          ) : (
            <Empty />
          )}
        </Panel>
        <div className="mt-5 space-y-3 lg:hidden">
          <TodaysNews stories={topStories(day, 3)} />
          <Events claims={day} n={3} />
          <Markets tickers={stripCoins(board, 5)} />
        </div>
        <div>
          <Heading>Popular today</Heading>
          <div className="space-y-3">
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
    body = (
      <Panel>
        {rows.length ? (
          <ul className="divide-y divide-line">
            {rows.map((t) => (
              <TalkRow key={t.entity.id} trend={t} ticker={prices.get(t.entity.id)} />
            ))}
          </ul>
        ) : (
          <Empty />
        )}
      </Panel>
    );
  }

  return (
    <div className="mx-auto max-w-[1232px] px-5 py-8 sm:px-10">
      <TopicsNav on="board" />
      <div className={SPLIT}>
        <div className="min-w-0">
          <Tabs tabs={tabs} label="Trending" />
          {body}
        </div>
        <TopicsRail />
      </div>
    </div>
  );
}
