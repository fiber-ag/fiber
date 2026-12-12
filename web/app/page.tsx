import Link from "next/link";
import { parseFilter, filterParams } from "@/lib/filters";
import { redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Box, Menu, Page, PageTabs, PageTitle } from "@/components/Page";
import { FollowButton } from "@/components/Prefs";
import { FeaturedQuote } from "@/components/TalkCard";
import { TopicList } from "@/components/TopicList";
import { listClaims, listVoices, parseClaimQuery, type FeedKind } from "@/lib/claims";
import { followingHref, followingView, type FollowingView } from "@/lib/following";
import { listTopics } from "@/lib/people";
import { groupTalks } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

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

/** Before the first follow: who to follow, what people are discussing, and one recent talk to show what lands here. */
async function Discover() {
  const [voices, topics, talk] = await Promise.all([listVoices(["person"]), listTopics({ days: 30, limit: 6 }), latestQuote([])]);
  const people = voices.filter((v) => v.said > 0).sort((a, b) => b.said - a.said || Date.parse(b.lastAt) - Date.parse(a.lastAt)).slice(0, 8);
  return (
    <>
      <p className="mt-5 max-w-[640px] text-[17px] leading-relaxed text-ink-soft">
        Follow the people whose views you want to keep. Their opinions, predictions and talks land here, newest first, with every outlet that carried them.
        Until then, <Link href={followingHref(EMPTY_VIEW, { scope: "everyone" })} className="font-medium text-accent hover:underline">read everyone</Link>.
      </p>
      <div className="mt-8 grid gap-[26px] lg:grid-cols-[minmax(0,1fr)_316px]">
        <Box>
          <header className="flex items-baseline justify-between gap-3 border-b border-line px-5 py-5 sm:px-[26px]">
            <h2 className="text-[21px] font-semibold tracking-[-0.03em] text-ink">People to follow</h2>
            <Link href="/people" className="text-[15px] font-medium text-accent hover:underline">See everyone</Link>
          </header>
          <ul className="divide-y divide-line">
            {people.map((p) => {
              const role = p.roles[0];
              const sub = role ? `${role.title}${role.org ? ` · ${role.org}` : ""}` : p.headline;
              return (
                <li key={p.id} className="flex gap-4 px-5 py-5 sm:px-[26px]">
                  <Link href={`/people/${encodeURIComponent(p.id)}`} className="shrink-0">
                    <Avatar name={p.name} image={p.image} className="size-[49px] text-[15px]" />
                  </Link>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <Link href={`/people/${encodeURIComponent(p.id)}`} className="text-[18px] font-semibold text-ink hover:underline">{p.name}</Link>
                        {sub && <p className="truncate text-[15px] text-ink-soft">{sub}</p>}
                      </div>
                      <FollowButton id={p.id} name={p.name} size="sm" />
                    </div>
                    <p className="mt-2 line-clamp-2 text-[16px] leading-[1.48] text-ink">{p.latest}</p>
                    <p className="mt-1.5 text-[14px] text-ink-soft">{p.said} claim{p.said === 1 ? "" : "s"} on record</p>
                  </div>
                </li>
              );
            })}
          </ul>
        </Box>
        <div className="space-y-5">
          <TopicList title="Topics people are discussing" topics={topics} track />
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
    <nav aria-label="Whose updates" className="inline-flex rounded-[10px] bg-surface p-1">
      {scopes.map((s) => (
        <Link
          key={s.scope}
          href={followingHref(view, { scope: s.scope })}
          scroll={false}
          aria-current={view.scope === s.scope ? "page" : undefined}
          className={`rounded-[8px] px-3.5 py-1.5 text-[15px] transition-colors ${
            view.scope === s.scope ? "bg-bg font-semibold text-ink shadow-[0_0_0_1px_var(--color-line)]" : "text-ink-soft hover:text-ink"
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
  // A search link from before Following took the home page.
  const filter = parseFilter(sp);
  if (filter.q) redirect(`/search?${filterParams(filter)}`);

  const prefs = await readPrefs();
  const view = followingView(new URLSearchParams(Object.entries(sp).flatMap(([k, v]) => v ? [[k, Array.isArray(v) ? v[0] : v]] : [])), prefs.people);
  const everyone = view.scope === "everyone";
  const header = (
    <div className="flex flex-wrap items-center gap-4">
      <PageTitle>Following</PageTitle>
      <ScopeSwitch view={view} />
      <Link href="/people" className="ml-auto inline-flex h-10 items-center gap-2.5 rounded-[9px] bg-accent px-4 text-[15.5px] font-medium text-white hover:bg-ink">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" className="size-[16px]" aria-hidden>
          <path d="M12 5v14M5 12h14" />
        </svg>
        Follow people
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

  const [feed, topics, talk] = await Promise.all([
    listClaims(parseClaimQuery(view.query)),
    prefs.topics.length ? listTopics({ ids: prefs.topics, limit: 8 }) : listTopics({ days: 30, limit: 3 }),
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
      <div className="grid gap-[26px] lg:grid-cols-[minmax(0,1fr)_316px]">
        <div className="min-w-0">
          <ClaimFeed
            key={view.query.toString()}
            initial={feed.claims}
            cursor={feed.next_cursor}
            query={view.query.toString()}
            post
            empty={
              <p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">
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
              </p>
            }
          />
        </div>
        <aside className="space-y-5">
          <TopicList title={prefs.topics.length ? "Topics you follow" : "Topics to track"} topics={topics} track={!prefs.topics.length} />
          {talk && <FeaturedQuote talk={talk} />}
        </aside>
      </div>
    </Page>
  );
}
