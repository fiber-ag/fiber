import Link from "next/link";
import { storyListHref, type StoryList } from "@/lib/stories";
import { PageTabs, PageTitle } from "./Page";
import { PageRail } from "./Rail";

const LISTS: { id: StoryList; label: string }[] = [
  { id: "trending", label: "Trending" },
  { id: "following", label: "Following" },
  { id: "all", label: "All stories" },
];

/**
 * The Topics title and its story lists. The market board (/companies) and the source feeds (/stories) stay reachable
 * at the end of the tabs, secondary.
 */
export function TopicsNav({ on }: { on: StoryList | "board" | "feeds" }) {
  const more = (here: boolean) => `shrink-0 text-[13.5px] hover:text-ink ${here ? "text-ink underline underline-offset-4" : "text-ink-soft"}`;
  return (
    <>
      <PageTitle>Topics</PageTitle>
      <PageTabs
        label="Story lists"
        tabs={LISTS.map((l) => ({ href: storyListHref(l.id), label: l.label, on: l.id === on }))}
        end={
          <>
            <Link href="/companies" className={more(on === "board")} aria-current={on === "board" ? "page" : undefined}>Coins and companies</Link>
            <Link href="/stories" className={more(on === "feeds")} aria-current={on === "feeds" ? "page" : undefined}>Source feeds</Link>
          </>
        }
      />
    </>
  );
}

/** The market rail beside the market board and source feeds from xl (narrower windows keep the feed whole). */
export function TopicsRail() {
  return (
    <aside className="hidden lg:block">
      <div className="xl:sticky xl:top-20 flex xl:max-h-[calc(100dvh-104px)] flex-col overflow-hidden rounded-xl border border-line bg-bg">
        <PageRail search={false} />
      </div>
    </aside>
  );
}
