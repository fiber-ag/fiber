import { PageTabs, PageTitle } from "./Page";
import { PageRail } from "./Rail";

const TABS = [
  { id: "discover", href: "/topics", label: "Discover" },
  { id: "trending", href: "/companies", label: "Trending" },
  { id: "stories", href: "/stories", label: "Stories" },
] as const;

/** The Topics title and its sections; Trending and Stories keep their own routes (/companies, /stories). */
export function TopicsNav({ on }: { on: (typeof TABS)[number]["id"] }) {
  return (
    <>
      <PageTitle>Topics</PageTitle>
      <PageTabs label="Topics sections" tabs={TABS.map((t) => ({ href: t.href, label: t.label, on: t.id === on }))} />
    </>
  );
}

/** The market rail beside Trending and Stories from xl (narrower windows keep the feed whole): prices, movers, how claims lean, what is heating up. */
export function TopicsRail() {
  return (
    <aside className="hidden lg:block">
      <div className="xl:sticky xl:top-20 flex xl:max-h-[calc(100dvh-104px)] flex-col overflow-hidden rounded-xl border border-line bg-bg">
        <PageRail search={false} />
      </div>
    </aside>
  );
}
