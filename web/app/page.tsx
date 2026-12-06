import Link from "next/link";
import { Column, Tabs } from "@/components/Column";
import { ClaimFeed } from "@/components/ClaimFeed";
import { ClaimTimeline } from "@/components/ClaimTimeline";
import { PageIntro } from "@/components/PageIntro";
import { PageRail, SearchBox } from "@/components/Rail";
import { marketBoard } from "@/lib/coingecko";
import { filterParams, parseFilter } from "@/lib/filters";
import { claimStats, listClaims } from "@/lib/claims";
import { formatAgo } from "@/lib/format";
import { signalsInWindow } from "@/lib/queries";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** The home feed: every resolved claim from the agent pipeline, newest first and endless, beside the day's news, topics and events. */
export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const [feed, latest, stats, day, board] = await Promise.all([
    listClaims({ source: filter.source, q: filter.q }),
    listClaims({ limit: 6 }),
    claimStats(),
    signalsInWindow(),
    marketBoard().catch(() => []),
  ]);
  const query = new URLSearchParams({ ...(filter.source && { source: filter.source }), ...(filter.q && { q: filter.q }) }).toString();
  const tabs = [null, ...SOURCE_GROUPS].map((source) => {
    const q = filterParams({ ...filter, source }).toString();
    return { href: q ? `/?${q}` : "/", label: source ? SOURCE_GROUP_LABEL[source] : "For you", on: filter.source === source };
  });

  return (
    <Column
      intro={
        !filter.q && (
          <PageIntro
            section="Fiber"
            title="What the market is saying, and what it did next."
            facts={[
              { label: "Live claims", value: stats.claims.toLocaleString("en-US") },
              { label: "Sources", value: stats.sources },
              { label: "Voices", value: stats.voices },
              { label: "Last claim", value: stats.latest ? <span suppressHydrationWarning>{formatAgo(stats.latest, Date.now())}</span> : "none yet" },
            ]}
          />
        )
      }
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
      <ClaimFeed key={query} initial={feed.claims} cursor={feed.next_cursor} query={query} />
    </Column>
  );
}
