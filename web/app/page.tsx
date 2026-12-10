import Link from "next/link";
import { Column, Tabs } from "@/components/Column";
import { ClaimFeed } from "@/components/ClaimFeed";
import { PageRail, SearchBox } from "@/components/Rail";
import { filterParams, parseFilter } from "@/lib/filters";
import { StoryRow } from "@/components/StoryRow";
import { listClaims } from "@/lib/claims";
import { listStories } from "@/lib/stories";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** The home page: the hottest open stories beside the market, moves after claims, how claims lean and what is heating up. A source tab or a search shows the claim feed instead. */
export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const claimFeed = !!(filter.source || filter.q);
  const [feed, stories] = await Promise.all([
    claimFeed ? listClaims({ source: filter.source, q: filter.q }) : null,
    claimFeed ? [] : listStories(),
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
      rail={<PageRail q={filter.q} />}
    >
      {feed ? (
        <ClaimFeed key={query} initial={feed.claims} cursor={feed.next_cursor} query={query} />
      ) : stories.length ? (
        <div className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg px-5">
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
