import Link from "next/link";
import { Tabs } from "@/components/Column";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Empty, Page, SPLIT } from "@/components/Page";
import { TopicsNav, TopicsRail } from "@/components/TopicsNav";
import { filterParams, parseFilter } from "@/lib/filters";
import { StoryRow } from "@/components/StoryRow";
import { listClaims } from "@/lib/claims";
import { listStories } from "@/lib/stories";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** Topics, Stories: the hottest open stories beside the market. A source tab or a search shows the claim feed instead. */
export default async function StoriesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const claimFeed = !!(filter.source || filter.q);
  const [feed, stories] = await Promise.all([
    claimFeed ? listClaims({ source: filter.source, q: filter.q }) : null,
    claimFeed ? [] : listStories(),
  ]);
  const query = new URLSearchParams({ ...(filter.source && { source: filter.source }), ...(filter.q && { q: filter.q }) }).toString();
  const tabs = [null, ...SOURCE_GROUPS].map((source) => {
    const q = filterParams({ ...filter, source }).toString();
    return { href: q ? `/stories?${q}` : "/stories", label: source ? SOURCE_GROUP_LABEL[source] : "Top stories", on: filter.source === source };
  });

  return (
    <Page q={filter.q}>
      <TopicsNav on="stories" />
      <div className={SPLIT}>
        <div className="min-w-0 space-y-4">
          <Tabs tabs={tabs} label="Story feeds" />
          {filter.q && (
            <p className="flex items-center gap-2 text-[13.5px] text-ink-soft">
              Results for <span className="font-semibold text-ink">“{filter.q}”</span>
              <Link href={filter.source ? `/stories?source=${filter.source}` : "/stories"} className="ml-auto text-accent hover:underline">
                Clear
              </Link>
            </p>
          )}
          {feed ? (
            <ClaimFeed key={query} initial={feed.claims} cursor={feed.next_cursor} query={query} />
          ) : stories.length ? (
            <div className="space-y-3">
              {stories.map((s) => (
                <StoryRow key={s.id} story={s} />
              ))}
            </div>
          ) : (
            <Empty>No stories yet.</Empty>
          )}
        </div>
        <TopicsRail />
      </div>
    </Page>
  );
}
