import Link from "next/link";
import { storyListHref, type StoryList } from "@/lib/stories";
import { PageTabs, PageTitle } from "./Page";
import { PageRail } from "./Rail";

const LISTS: { id: StoryList; label: string }[] = [
  { id: "trending", label: "Trending stories" },
  { id: "following", label: "My stories" },
  { id: "all", label: "All stories" },
];

export function TopicsNav({ on }: { on: StoryList | "board" | "feeds" | "explore" | "tracked" }) {
  const legacy = on === "board" || on === "feeds";
  const more = (here: boolean) => `shrink-0 text-[13.5px] hover:text-ink ${here ? "text-ink underline underline-offset-4" : "text-ink-soft"}`;
  return (
    <>
      {legacy ? <PageTitle>{on === "board" ? "Markets" : "Browse by source"}</PageTitle> : <h1 className="text-[36px] leading-tight font-semibold tracking-tight">Topics</h1>}
      <PageTabs
        label="Topics"
        tabs={[
          { href: "/topics", label: "Explore", on: on === "explore" },
          { href: "/topics?list=tracked", label: "Following", on: on === "tracked" },
          ...LISTS.map((l) => ({ href: storyListHref(l.id), label: l.label, on: l.id === on })),
        ]}
        end={
          legacy && (
            <>
              <Link href="/companies?tab=trending" className={more(on === "board")} aria-current={on === "board" ? "page" : undefined}>Markets</Link>
              <Link href="/stories" className={more(on === "feeds")} aria-current={on === "feeds" ? "page" : undefined}>Source feeds</Link>
            </>
          )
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
