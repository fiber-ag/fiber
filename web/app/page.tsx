import Link from "next/link";
import { redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Box, Menu, Page, PageTabs, PageTitle, withParam } from "@/components/Page";
import { FollowButton } from "@/components/Prefs";
import { FeaturedQuote } from "@/components/TalkCard";
import { TopicList } from "@/components/TopicList";
import { FEED_KINDS, listClaims, listVoices, parseClaimQuery, type FeedKind } from "@/lib/claims";
import { listTopics } from "@/lib/people";
import { groupTalks } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
const one = (sp: Params, k: string) => (Array.isArray(sp[k]) ? sp[k][0] : sp[k]) ?? null;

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
    <Page>
      <PageTitle>Following</PageTitle>
      <p className="mt-3 max-w-[640px] text-[17px] leading-relaxed text-ink-soft">
        Follow the people whose views you want to keep. Their opinions, predictions and talks land here, newest first, with every outlet that carried them.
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
    </Page>
  );
}

/** Following: what the people this reader follows said, by kind, newest or most reported first. */
export default async function FollowingPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  // Links from before Following took the home page: a search, or a Stories source tab.
  const q = one(sp, "q");
  if (q) redirect(`/search?q=${encodeURIComponent(q)}`);
  const source = one(sp, "source");
  if (source) redirect(`/stories?source=${encodeURIComponent(source)}`);

  const prefs = await readPrefs();
  if (!prefs.people.length) return <Discover />;

  const raw = one(sp, "kind");
  const kind = FEED_KINDS.includes(raw as FeedKind) ? (raw as FeedKind) : null;
  const sort = one(sp, "sort") === "reported" ? "reported" : null;
  const params = new URLSearchParams();
  for (const id of prefs.people) params.append("speaker", id);
  if (kind) params.set("kind", kind);
  if (sort) params.set("sort", sort);
  const [feed, topics, talk] = await Promise.all([
    listClaims(parseClaimQuery(params)),
    prefs.topics.length ? listTopics({ ids: prefs.topics, limit: 8 }) : listTopics({ days: 30, limit: 3 }),
    latestQuote(prefs.people),
  ]);
  const here = { kind, sort };

  return (
    <Page>
      <div className="flex items-center gap-4">
        <PageTitle>Following</PageTitle>
        <Link href="/people" className="ml-auto inline-flex h-10 items-center gap-2.5 rounded-[9px] bg-accent px-4 text-[15.5px] font-medium text-white hover:bg-ink">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" className="size-[16px]" aria-hidden>
            <path d="M12 5v14M5 12h14" />
          </svg>
          Follow people
        </Link>
      </div>
      <PageTabs
        label="Kinds of update"
        tabs={TABS.map((t) => ({ href: withParam("/", here, "kind", t.kind), label: t.label, on: t.kind === kind }))}
        end={
          <Menu
            label="Sort"
            items={[
              { href: withParam("/", here, "sort", null), label: "Newest first", on: !sort },
              { href: withParam("/", here, "sort", "reported"), label: "Most reported", on: !!sort },
            ]}
          />
        }
      />
      <div className="grid gap-[26px] lg:grid-cols-[minmax(0,1fr)_316px]">
        <div className="min-w-0">
          <ClaimFeed
            key={params.toString()}
            initial={feed.claims}
            cursor={feed.next_cursor}
            query={params.toString()}
            post
            empty={
              <p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">
                {kind ? `No ${TABS.find((t) => t.kind === kind)!.label.toLowerCase()} from the people you follow yet.` : "Nothing from the people you follow yet."}{" "}
                <Link href="/people" className="font-medium text-accent hover:underline">Follow more people</Link>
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
