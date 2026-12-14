import Link from "next/link";
import { parseFilter, filterParams } from "@/lib/filters";
import { redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Box, Empty, Page, PageTabs, PageTitle, SPLIT, SubTitle } from "@/components/Page";
import { FollowButton } from "@/components/Prefs";
import { FeaturedQuote } from "@/components/TalkCard";
import { StoryRail } from "@/components/StoryRow";
import { feedOutlets, listClaims, listVoices, parseClaimQuery, type FeedKind } from "@/lib/claims";
import { followingHref, followingView, type FollowingView } from "@/lib/following";
import { groupTalks } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";
import { listStories } from "@/lib/stories";

/** The rail's stories: what the reader follows when they follow any, else what is trending. */
async function railStories(prefs: { stories: string[]; topics: string[] }) {
  const mine = prefs.stories.length || prefs.topics.length;
  const page = await listStories(mine ? { list: "following", stories: prefs.stories, topics: prefs.topics, limit: 6 } : { list: "trending" });
  return mine
    ? { title: "Stories you follow", stories: page.stories, href: "/topics?list=following" }
    : { title: "Trending stories", stories: page.stories.slice(0, 6), href: "/topics?list=trending" };
}

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

const TABS: { kind: FeedKind | null; label: string }[] = [
  { kind: null, label: "All updates" },
  { kind: "opinion", label: "Opinions" },
  { kind: "prediction", label: "Forecast statements" },
  { kind: "talk", label: "Talks" },
];

/** The newest quote from a talk by one of `people`, or by anyone when nobody is followed yet. */
async function latestQuote(people: string[]) {
  const { claims } = await listClaims({ speakers: people, kind: "talk", limit: 1 });
  return groupTalks(claims)[0] ?? null;
}

/** Before the first follow: who to follow, the stories people are discussing, and one recent talk to show what lands here. */
async function Discover() {
  const voices = await listVoices(["person"]);
  const people = voices.filter((v) => v.said > 0).sort((a, b) => b.said - a.said || Date.parse(b.lastAt) - Date.parse(a.lastAt)).slice(0, 3);
  return (
    <>
      <p className="mt-3 max-w-[640px] text-[15px] leading-relaxed text-ink-soft">
        Choose people to see their statements and recorded talks here. You can also <Link href="/following" className="font-medium text-accent hover:underline">read everyone</Link>.
      </p>
      <div className="mt-6 max-w-[860px]">
        <Box>
          <header className="flex items-baseline justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5">
            <SubTitle>People to follow</SubTitle>
            <Link href="/people" className="text-[13px] font-medium text-accent hover:underline">Find more people</Link>
          </header>
          <ul className="divide-y divide-line">
            {people.map((p) => {
              const role = p.roles[0];
              const sub = role ? `${role.title}${role.org ? ` · ${role.org}` : ""}` : p.headline;
              return (
                <li key={p.id} className="flex gap-3 px-4 py-4 sm:px-5">
                  <Link href={`/people/${encodeURIComponent(p.id)}`} className="shrink-0">
                    <Avatar name={p.name} image={p.image} className="size-9 text-[12px]" />
                  </Link>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <Link href={`/people/${encodeURIComponent(p.id)}`} className="text-[15px] font-semibold text-ink hover:underline">{p.name}</Link>
                        {sub && <p className="truncate text-[13.5px] text-ink-soft">{sub}</p>}
                      </div>
                      <FollowButton id={p.id} name={p.name} size="sm" />
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-[15px] leading-[1.5] text-ink">{p.latest}</p>
                    <p className="mt-1 text-[13px] text-ink-soft">{p.said} statement{p.said === 1 ? "" : "s"} on record</p>
                  </div>
                </li>
              );
            })}
          </ul>
        </Box>
      </div>
    </>
  );
}

/** Everyone or Following, beside the title; it keeps the kind and sort the reader picked. */
function ScopeSwitch({ view, count }: { view: FollowingView; count: number }) {
  const scopes = [
    { scope: "everyone" as const, label: "Everyone" },
    { scope: "following" as const, label: count ? `People I follow · ${count}` : "People I follow" },
  ];
  return (
    <nav aria-label="Whose updates" className="inline-flex rounded-lg bg-surface p-0.5">
      {scopes.map((s) => (
        <Link
          key={s.scope}
          href={followingHref(view, { scope: s.scope })}
          scroll={false}
          aria-current={view.scope === s.scope ? "page" : undefined}
          className={`rounded-md px-3 py-1 text-[13.5px] transition-colors ${
            view.scope === s.scope ? "bg-bg font-medium text-ink shadow-[0_0_0_1px_var(--color-line)]" : "text-ink-soft hover:text-ink"
          }`}
        >
          {s.label}
        </Link>
      ))}
    </nav>
  );
}

/**
 * Following: every claim by default (Everyone, filterable by source), or with `scope=following` what the people this
 * reader follows said; by kind, newest or most reported first.
 */
export default async function FollowingPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  // A search link from before Following took the home page, forwarded here with its filters.
  const filter = parseFilter(sp);
  if (filter.q) redirect(`/search?${filterParams(filter)}`);

  const prefs = await readPrefs();
  const view = followingView(new URLSearchParams(Object.entries(sp).flatMap(([k, v]) => v ? [[k, Array.isArray(v) ? v[0] : v]] : [])), prefs.people);
  const everyone = view.scope === "everyone";
  const header = (
    <div className="flex flex-wrap items-center gap-3">
      <PageTitle>Feed</PageTitle>
      <Link href="/people" className="ml-auto text-[14px] font-medium text-accent hover:underline sm:order-last">Find people →</Link>
      <div className="w-full sm:w-auto">
        <ScopeSwitch view={view} count={prefs.people.length} />
      </div>
    </div>
  );
  if (!everyone && !prefs.people.length) {
    return (
      <Page>
        {header}
        <Discover />
      </Page>
    );
  }

  const [feed, rail, talk, outlets] = await Promise.all([
    listClaims(parseClaimQuery(view.query)),
    railStories(prefs),
    latestQuote(everyone ? [] : prefs.people),
    feedOutlets(),
  ]);
  const kindLabel = view.kind && TABS.find((t) => t.kind === view.kind)!.label.toLowerCase();

  return (
    <Page>
      {header}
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
            layout={view.kind === "talk" ? "talks" : everyone ? "list" : "personal"}
            empty={
              <Empty>
                {everyone ? (
                  <>
                    {kindLabel ? `No ${kindLabel}` : "Nothing"}
                    {view.source ? ` from ${SOURCE_GROUP_LABEL[view.source]}` : ""} yet.
                  </>
                ) : (
                  <>
                    {kindLabel ? `No ${kindLabel} from the people you follow yet.` : "Nothing from the people you follow yet."}{" "}
                    <Link href="/people" className="font-medium text-accent hover:underline">Follow more people</Link>
                  </>
                )}
              </Empty>
            }
          />
        </div>
        <aside className="space-y-4">
          <StoryRail {...rail} />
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
        {view.scope === "following" && <input type="hidden" name="scope" value="following" />}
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
        {view.scope === "everyone" && <label>Source group
          <select name="source" className={select} defaultValue={view.source ?? ""}>
            <option value="">All groups</option>
            {SOURCE_GROUPS.map((g) => <option key={g} value={g}>{SOURCE_GROUP_LABEL[g]}</option>)}
          </select>
        </label>}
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
