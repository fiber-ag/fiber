import Link from "next/link";
import { Tabs } from "@/components/Column";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Empty, Page, SPLIT } from "@/components/Page";
import { TopicsNav, TopicsRail } from "@/components/TopicsNav";
import { filterParams, parseFilter } from "@/lib/filters";
import { StoryRows } from "@/components/StoryRow";
import { listClaims } from "@/lib/claims";
import { readPrefs } from "@/lib/prefs-server";
import { followedStories, listStories } from "@/lib/stories";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** Topics, Source feeds: the claims from one group of sources beside the market; with no source, the trending stories. */
export default async function StoriesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const claimFeed = !!(filter.source || filter.q);
  const prefs = await readPrefs();
  const [feed, stories, followed] = await Promise.all([
    claimFeed ? listClaims({ source: filter.source, q: filter.q }) : null,
    claimFeed ? [] : listStories().then((p) => p.stories),
    followedStories(prefs.stories),
  ]);
  const query = new URLSearchParams({ ...(filter.source && { source: filter.source }), ...(filter.q && { q: filter.q }) }).toString();
  const tabs = [null, ...SOURCE_GROUPS].map((source) => {
    const q = filterParams({ ...filter, source }).toString();
    return { href: q ? `/stories?${q}` : "/stories", label: source === "live" ? "Broadcast excerpts" : source ? SOURCE_GROUP_LABEL[source] : "Top stories", on: filter.source === source };
  });

  return (
    <Page q={filter.q}>
      <TopicsNav on="feeds" />
      <div className={SPLIT}>
        <div className="min-w-0 space-y-4">
          <Tabs tabs={tabs} label="Story feeds" />
          {feed && <div className="flex flex-wrap justify-between gap-2 text-sm text-ink-soft">
            <span>{filter.source === "live" ? "Recorded broadcasts" : "Individual reports"}</span>
            <Link className="text-accent hover:underline" href={filter.q ? `/topics?list=all&q=${encodeURIComponent(filter.q)}` : "/topics?list=trending"}>Browse grouped stories →</Link>
          </div>}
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
            <StoryRows stories={stories} followed={followed} />
          ) : (
            <Empty>No stories yet.</Empty>
          )}
        </div>
        <TopicsRail />
      </div>
    </Page>
  );
}
