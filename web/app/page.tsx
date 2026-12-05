import Link from "next/link";
import { Column, RailCards, Tabs } from "@/components/Column";
import { LiveFeed } from "@/components/LiveFeed";
import { Markets, SearchBox, TodaysNews, WhatsHappening } from "@/components/Rail";
import { marketBoard } from "@/lib/coingecko";
import { filterParams, parseFilter } from "@/lib/filters";
import { stripCoins, topStories, trending } from "@/lib/front";
import { PAGE_SIZE, listSignals, maxSignalId, signalsInWindow } from "@/lib/queries";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** The home timeline: every claim anyone made, newest first and endless, with the day's news and trends beside it. */
export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  // Read the high-water mark first so a claim landing between the queries is streamed, not lost.
  const afterId = await maxSignalId();
  const [feed, day, board] = await Promise.all([listSignals(filter), signalsInWindow(), marketBoard().catch(() => [])]);
  const query = filterParams(filter).toString();
  const tabs = [null, ...SOURCE_GROUPS].map((source) => {
    const q = filterParams({ ...filter, source }).toString();
    return { href: q ? `/?${q}` : "/", label: source ? SOURCE_GROUP_LABEL[source] : "For you", on: filter.source === source };
  });

  return (
    <Column
      header={
        <>
          <Tabs tabs={tabs} label="Feeds" />
          {filter.q && (
            <p className="flex items-center gap-2 border-t border-line px-4 py-2 text-[14px] text-ink-soft">
              Results for <span className="font-semibold text-ink">“{filter.q}”</span>
              <Link href={filter.source ? `/?source=${filter.source}` : "/"} className="ml-auto text-accent hover:underline">
                Clear
              </Link>
            </p>
          )}
        </>
      }
      rail={
        <>
          <SearchBox q={filter.q} />
          <RailCards>
            <TodaysNews stories={topStories(day, 3)} />
            <WhatsHappening trends={trending(day, 5)} />
            <Markets tickers={stripCoins(board, 5)} />
          </RailCards>
        </>
      }
    >
      <LiveFeed key={query} initial={feed} query={query} pageSize={PAGE_SIZE} afterId={afterId} />
    </Column>
  );
}
