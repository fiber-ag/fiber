import Link from "next/link";
import { redirect } from "next/navigation";
import { Landing } from "@/components/Landing";
import { Empty, Page } from "@/components/Page";
import { TrackButton } from "@/components/Prefs";
import { StoryRows } from "@/components/StoryRow";
import { TopicsNav } from "@/components/TopicsNav";
import { landingStories } from "@/lib/landing-data";
import { topicsByIds } from "@/lib/people";
import { readPrefs } from "@/lib/prefs-server";
import { followedStories, listStories, parseStoryList, storyListHref, type StoryQuery } from "@/lib/stories";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
const one = (sp: Params, k: string) => (Array.isArray(sp[k]) ? sp[k][0] : sp[k]) ?? null;

const more = "font-medium text-accent hover:underline";

/** Topics: the stories people are talking about, as Trending, the ones this reader follows, or all of them. */
export default async function TopicsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  // Topics was a topic finder; its old search links (/topics?q=) now go to the search that finds topics and stories.
  const q = one(sp, "q")?.trim();
  if (q) redirect(`/search?${new URLSearchParams({ q })}`);
  const list = parseStoryList(one(sp, "list"));
  const cursor = one(sp, "after");
  const prefs = await readPrefs();
  const query: StoryQuery =
    list === "trending" ? { list } : list === "all" ? { list, cursor } : { list, stories: prefs.stories, topics: prefs.topics, cursor };
  const [page, followed, tracked] = await Promise.all([
    listStories(query),
    followedStories(prefs.stories),
    list === "following" ? topicsByIds(prefs.topics) : [],
  ]);
  const nothingFollowed = list === "following" && !followed.length && !tracked.length;
  const suggestion = nothingFollowed ? (await listStories()).stories[0] : undefined;
  const subject = suggestion?.tags[0];
  // Trending with stories is the front page; its windows end when its counts were read.
  const landing = list === "trending" && page.stories.length ? await landingStories(page.stories) : null;
  if (landing) {
    return (
      <Page>
        <TopicsNav on={list} />
        <Landing stories={landing} followed={followed} asOf={Date.now()} />
      </Page>
    );
  }

  return (
    <Page>
      <TopicsNav on={list} />

      {tracked.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="mr-1 text-[13px] text-ink-soft">Topics you follow</span>
          {tracked.map((t) => (
            <span key={t.id} className="inline-flex items-center gap-1.5 rounded-full border border-line py-0.5 pr-0.5 pl-3 text-[13px]">
              <Link href={`/topics/${encodeURIComponent(t.id)}`} className="text-ink hover:underline">
                <span aria-hidden className="text-ink-faint">#</span>
                {t.name}
              </Link>
              <TrackButton compact id={t.id} name={t.name} />
            </span>
          ))}
        </div>
      )}

      <div>
        {page.stories.length ? (
          list === "following" ? (
            <div className="space-y-5">
              {tracked.length > 0 && <p className="text-sm text-ink-soft">Topics include future stories. A story you unfollow can still appear through a topic.</p>}
              {[true, false].map(direct => {
                const group = page.stories.filter(s => Boolean(s.reason?.followed) === direct);
                return group.length ? (
                  <section key={String(direct)}>
                    <h2 className="mb-2 font-medium">{direct ? "Following directly" : "From your topics"}</h2>
                    <StoryRows stories={group} followed={followed} why />
                  </section>
                ) : null;
              })}
            </div>
          ) : <StoryRows stories={page.stories} followed={followed} />
        ) : nothingFollowed ? (
          <div className="space-y-4">
            <h2 className="font-medium">Follow a story for updates</h2>
            {suggestion && <StoryRows stories={[suggestion]} followed={[]} />}
            {subject && <div className="flex flex-wrap items-center gap-3 text-sm">
              <TrackButton id={subject.id} name={subject.name} />
              <span>Include future stories about {subject.name}.</span>
            </div>}
            <Link href={storyListHref("trending")} className={more}>See what is trending →</Link>
          </div>
        ) : list === "trending" ? (
          <Empty>
            No story has enough sources to trend right now. <Link href={storyListHref("all")} className={more}>See all stories</Link>
          </Empty>
        ) : (
          <Empty>
            {cursor ? "No more stories." : list === "following" ? "Nothing yet from what you follow." : "No stories yet."}
          </Empty>
        )}
      </div>

      {(cursor || page.next) && (
        <nav aria-label="More stories" className="mt-4 flex items-center justify-between text-[14px]">
          {cursor ? <Link href={storyListHref(list)} className={more}>Newest</Link> : <span />}
          {page.next && <Link href={storyListHref(list, page.next)} className={more}>Older stories</Link>}
        </nav>
      )}
    </Page>
  );
}
