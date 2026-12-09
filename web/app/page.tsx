import Link from "next/link";
import { Column, Tabs } from "@/components/Column";
import { ClaimFeed } from "@/components/ClaimFeed";
import { ClaimTimeline } from "@/components/ClaimTimeline";
import { PageRail, SearchBox } from "@/components/Rail";
import { marketBoard } from "@/lib/coingecko";
import { filterParams, parseFilter } from "@/lib/filters";
import { StoryRow } from "@/components/StoryRow";
import { listClaims } from "@/lib/claims";
import { signalsInWindow } from "@/lib/queries";
import { listStories } from "@/lib/stories";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** The home page: the hottest open stories beside the day's news, topics and events. A source tab or a search shows the claim feed instead. */
export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const claimFeed = !!(filter.source || filter.q);
  const [feed, stories, latest, day, board] = await Promise.all([
    claimFeed ? listClaims({ source: filter.source, q: filter.q }) : null,
    claimFeed ? [] : listStories(),
    listClaims({ limit: 6 }),
    signalsInWindow(),
    marketBoard().catch(() => []),
  ]);
  const query = new URLSearchParams({ ...(filter.source && { source: filter.source }), ...(filter.q && { q: filter.q }) }).toString();
  const tabs = [null, ...SOURCE_GROUPS].map((source) => {
    const q = filterParams({ ...filter, source }).toString();
    return { href: q ? `/?${q}` : "/", label: source ? SOURCE_GROUP_LABEL[source] : "Stories", on: filter.source === source };
  });

  return (
    <Column
      header={
        <>
          <div className="lg:hidden">
            <SearchBox q={filter.q} />
          </div>
          <Tabs tabs={tabs} label="Feeds" />
          {filter.q && (
            <p className="flex items-center gap-2 text-[14px] text-ink-soft">
              Results for <span className="font-semibold text-ink">“{filter.q}”</span>
              <Link href={filter.source ? `/?source=${filter.source}` : "/"} className="ml-auto text-accent hover:underline">
                Clear
              </Link>
            </p>
          )}
        </>
      }
      rail={<PageRail claims={day} board={board} q={filter.q} lead={<ClaimTimeline claims={latest.claims} />} />}
    >
      {feed ? (
        <ClaimFeed key={query} initial={feed.claims} cursor={feed.next_cursor} query={query} />
      ) : stories.length ? (
        <div className="divide-y divide-line">
          {stories.map((s) => (
            <StoryRow key={s.id} story={s} />
          ))}
        </div>
      ) : (
        <p className="py-12 text-center text-ink-soft">No stories yet.</p>
      )}
    </Column>
  );
}
