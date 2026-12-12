import Link from "next/link";
import { parseFilter, filterParams } from "@/lib/filters";
import { redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Box, Empty, Menu, Page, PageTabs, PageTitle, SPLIT, SubTitle } from "@/components/Page";
import { FollowButton } from "@/components/Prefs";
import { FeaturedQuote } from "@/components/TalkCard";
import { StoryRail } from "@/components/StoryRow";
import { listClaims, listVoices, parseClaimQuery, type FeedKind } from "@/lib/claims";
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
    : { title: "Trending stories", stories: page.stories.slice(0, 6), href: "/topics" };
}

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

const TABS: { kind: FeedKind | null; label: string }[] = [
  { kind: null, label: "All updates" },
  { kind: "opinion", label: "Opinions" },
  { kind: "prediction", label: "Predictions" },
  { kind: "talk", label: "Talks" },
];

/** The newest quote from a talk by one of `people`, or by anyone when nobody is followed yet. */
async function latestQuote(people: string[]) {
  const { claims } = await listClaims({ speakers: people, kind: "talk", limit: 1 });
  return groupTalks(claims)[0] ?? null;
}

/** Before the first follow: who to follow, the stories people are discussing, and one recent talk to show what lands here. */
async function Discover() {
  const [voices, stories, talk] = await Promise.all([listVoices(["person"]), listStories(), latestQuote([])]);
  const people = voices.filter((v) => v.said > 0).sort((a, b) => b.said - a.said || Date.parse(b.lastAt) - Date.parse(a.lastAt)).slice(0, 8);
  return (
    <>
      <p className="mt-3 max-w-[640px] text-[15px] leading-relaxed text-ink-soft">
        Follow the people whose views you want to keep. Their opinions, predictions and talks land here, newest first, with every outlet that carried them.
        Until then, <Link href={followingHref(EMPTY_VIEW, { scope: "everyone" })} className="font-medium text-accent hover:underline">read everyone</Link>.
      </p>
      <div className={`mt-6 ${SPLIT}`}>
        <Box>
          <header className="flex items-baseline justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5">
            <SubTitle>People to follow</SubTitle>
            <Link href="/people" className="text-[13px] font-medium text-accent hover:underline">See everyone</Link>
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
                    <p className="mt-1 text-[13px] text-ink-soft">{p.said} claim{p.said === 1 ? "" : "s"} on record</p>
                  </div>
                </li>
              );
            })}
          </ul>
        </Box>
        <div className="space-y-4">
          <StoryRail title="Stories people are discussing" stories={stories.stories.slice(0, 6)} />
          {talk && <FeaturedQuote talk={talk} />}
        </div>
      </div>
    </>
  );
}

const EMPTY_VIEW = followingView(new URLSearchParams(), []);

/** Following or Everyone, beside the title; it keeps the kind and sort the reader picked. */
function ScopeSwitch({ view }: { view: FollowingView }) {
  const scopes = [
    { scope: "following" as const, label: "Following" },
    { scope: "everyone" as const, label: "Everyone" },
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
 * Following: what the people this reader follows said, or with Everyone every claim (filterable by source), by kind,
 * newest or most reported first.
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
    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
      <PageTitle>Following</PageTitle>
      <ScopeSwitch view={view} />
      <Link href="/people" aria-label="Follow people" className="ml-auto inline-flex size-9 items-center justify-center gap-1.5 rounded-lg bg-accent sm:h-8 sm:w-auto sm:px-3 text-[14px] font-medium text-white hover:bg-ink">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" className="size-[18px] sm:size-[15px]" aria-hidden>
          <circle cx="9" cy="7" r="3.5" />
          <path d="M2 20v-1a7 6 0 0 1 14 0v1M19 7v8m-4-4h8" />
        </svg>
        <span className="hidden sm:inline">Follow people</span>
      </Link>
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

  const [feed, rail, talk] = await Promise.all([
    listClaims(parseClaimQuery(view.query)),
    railStories(prefs),
    latestQuote(everyone ? [] : prefs.people),
  ]);
  const kindLabel = view.kind && TABS.find((t) => t.kind === view.kind)!.label.toLowerCase();

  return (
    <Page>
      {header}
      <PageTabs
        label="Kinds of update"
        tabs={TABS.map((t) => ({ href: followingHref(view, { kind: t.kind }), label: t.label, on: t.kind === view.kind }))}
        end={
          <>
            {everyone && (
              <Menu
                label="Source"
                items={[null, ...SOURCE_GROUPS].map((source) => ({
                  href: followingHref(view, { source }),
                  label: source ? SOURCE_GROUP_LABEL[source] : "All sources",
                  on: view.source === source,
                }))}
              />
            )}
            <Menu
              label="Sort"
              items={[
                { href: followingHref(view, { sort: null }), label: "Newest first", on: !view.sort },
                { href: followingHref(view, { sort: "reported" }), label: "Most reported", on: !!view.sort },
              ]}
            />
          </>
        }
      />
      <div className={SPLIT}>
        <div className="min-w-0">
          <ClaimFeed
            key={view.query.toString()}
            initial={feed.claims}
            cursor={feed.next_cursor}
            query={view.query.toString()}
            post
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
