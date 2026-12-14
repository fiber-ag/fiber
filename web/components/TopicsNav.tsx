import { PageTabs, PageTitle } from "./Page";
import { PageRail } from "./Rail";

export function TopicsNav({ on }: { on: "board" | "feeds" }) {
  return (
    <>
      <PageTitle>{on === "board" ? "Markets" : "Browse by source"}</PageTitle>
      <PageTabs
        label="Topics"
        tabs={[
          { href: "/topics", label: "Stories", on: false },
          { href: "/companies?tab=trending", label: "Markets", on: on === "board" },
          { href: "/stories", label: "Source feeds", on: on === "feeds" },
        ]}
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
