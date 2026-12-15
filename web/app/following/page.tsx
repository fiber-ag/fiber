import Link from "next/link";
import { parseFilter, filterParams } from "@/lib/filters";
import { redirect } from "next/navigation";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Empty, Page, PageTabs, PageTitle, SPLIT } from "@/components/Page";
import { FeaturedQuote } from "@/components/TalkCard";
import { StoryRail } from "@/components/StoryRow";
import { feedOutlets, listClaims, parseClaimQuery, type FeedKind } from "@/lib/claims";
import { followingHref, followingView, type FollowingView } from "@/lib/following";
import { groupTalks } from "@/lib/posts";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";
import { listStories } from "@/lib/stories";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

const TABS: { kind: FeedKind | null; label: string }[] = [
  { kind: null, label: "All updates" },
  { kind: "opinion", label: "Opinions" },
  { kind: "prediction", label: "Forecast statements" },
  { kind: "talk", label: "Talks" },
];

/** Every claim, filterable by kind, source, format and outlet. */
export default async function FollowingPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  // Preserve search links forwarded from older feed URLs.
  const filter = parseFilter(sp);
  if (filter.q) redirect(`/search?${filterParams(filter)}`);

  const view = followingView(new URLSearchParams(Object.entries(sp).flatMap(([k, v]) => v ? [[k, Array.isArray(v) ? v[0] : v]] : [])));
  const [feed, rail, talks, outlets] = await Promise.all([
    listClaims(parseClaimQuery(view.query)),
    listStories(),
    listClaims({ kind: "talk", limit: 1 }),
    feedOutlets(),
  ]);
  const talk = groupTalks(talks.claims)[0] ?? null;
  const kindLabel = view.kind && TABS.find((t) => t.kind === view.kind)!.label.toLowerCase();

  return (
    <Page>
      <PageTitle>Feed</PageTitle>
      <PageTabs
        label="Kinds of update"
        tabs={TABS.map((t) => ({ href: followingHref(view, { kind: t.kind }), label: t.label, on: t.kind === view.kind }))}
        end={<Filters view={view} outlets={outlets} />}
      />
      <ActiveFilters view={view} outlets={outlets} />
      <div className={SPLIT}>
        <div className="min-w-0">
          <ClaimFeed
            key={view.query.toString()}
            initial={feed.claims}
            cursor={feed.next_cursor}
            query={view.query.toString()}
            post
            layout={view.kind === "talk" ? "talks" : "list"}
            empty={
              <Empty>
                {kindLabel ? `No ${kindLabel}` : "Nothing"}
                {view.source ? ` from ${SOURCE_GROUP_LABEL[view.source]}` : ""} yet.
              </Empty>
            }
          />
        </div>
        <aside className="space-y-4">
          <StoryRail title="Trending stories" stories={rail.stories.slice(0, 6)} />
          {talk && <FeaturedQuote talk={talk} />}
        </aside>
      </div>
    </Page>
  );
}

type FilterProps = { view: FollowingView; outlets: Awaited<ReturnType<typeof feedOutlets>> };

function Filters({ view, outlets }: FilterProps) {
  const select = "mt-1 block h-9 w-full rounded-md border border-line bg-bg px-2 text-[16px] text-ink sm:text-[14px]";
  return (
    <details key={view.query.toString()} className="relative">
      <summary className="cursor-pointer py-2 text-[14px] font-medium text-accent">Filters</summary>
      <form action="/following" className="absolute right-0 z-20 grid max-h-[70dvh] w-[min(300px,calc(100vw-2rem))] gap-3 overflow-auto rounded-lg border border-line bg-bg p-4 text-[13px] text-ink-soft shadow-md">
        {view.kind && <input type="hidden" name="kind" value={view.kind} />}
        <label>Sort
          <select name="sort" className={select} defaultValue={view.sort ?? ""}>
            <option value="">Newest first</option>
            <option value="reported">Covered by the most outlets</option>
          </select>
        </label>
        <label>Format
          <select name="format" className={select} defaultValue={view.format ?? ""}>
            <option value="">All formats</option>
            <option value="article">Articles and posts</option>
            <option value="stream">Recordings</option>
          </select>
        </label>
        <label>Outlet
          <select name="outlet" className={select} defaultValue={view.outlet ?? ""}>
            <option value="">All outlets</option>
            {outlets.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
        <label>Source group
          <select name="source" className={select} defaultValue={view.source ?? ""}>
            <option value="">All groups</option>
            {SOURCE_GROUPS.map((g) => <option key={g} value={g}>{SOURCE_GROUP_LABEL[g]}</option>)}
          </select>
        </label>
        <button type="submit" className="h-9 rounded-md bg-accent text-[14px] text-white">Apply filters</button>
      </form>
    </details>
  );
}

function ActiveFilters({ view, outlets }: FilterProps) {
  if (!view.source && !view.format && !view.outlet && !view.sort) return null;
  const chip = (key: "source" | "format" | "outlet" | "sort", label: string) => (
    <Link href={followingHref(view, { [key]: null })} aria-label={`Remove ${label}`} className="rounded-md bg-accent-chip px-2 py-1 text-accent">{label} ×</Link>
  );
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 text-[13px]">
      {view.source && chip("source", SOURCE_GROUP_LABEL[view.source])}
      {view.format && chip("format", view.format === "stream" ? "Recordings" : "Articles and posts")}
      {view.outlet && chip("outlet", outlets.find((o) => o.id === view.outlet)?.label ?? view.outlet)}
      {view.sort && chip("sort", "Covered by the most outlets")}
      <Link className="text-accent hover:underline" href={followingHref(view, { source: null, sort: null, outlet: null, format: null })}>Reset filters</Link>
      {view.sort && <p className="w-full text-ink-soft">Several outlets may rely on the same original report. Coverage alone doesn’t confirm a statement.</p>}
    </div>
  );
}
