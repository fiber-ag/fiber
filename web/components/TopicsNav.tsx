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

/** The market rail beside Trending and Stories on wide screens: prices, movers, how claims lean, what is heating up. */
export function TopicsRail() {
  return (
    <aside className="hidden lg:block">
      <div className="sticky top-[108px] flex max-h-[calc(100dvh-132px)] flex-col overflow-hidden rounded-[16px] border border-line bg-bg">
        <PageRail search={false} />
      </div>
    </aside>
  );
}
