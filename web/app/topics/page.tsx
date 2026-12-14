import Link from "next/link";
import { redirect } from "next/navigation";
import { InfiniteList } from "@/components/InfiniteList";
import { Avatar } from "@/components/Avatar";
import { listTopics } from "@/lib/people";
import { listStories, topicsHref, type StoryRowView } from "@/lib/stories";
import { storyHref } from "@/lib/story-tabs";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

function Byline({ story }: { story: StoryRowView }) {
  const names = story.voices.slice(0, 2).map(v => v.name);
  const others = story.people - names.length;
  if (!names.length) return <span>{story.sources} {story.sources === 1 ? "source" : "sources"}</span>;
  return (
    <span className="flex items-center gap-2.5">
      <span aria-hidden className="flex -space-x-1.5">
        {story.voices.slice(0, 3).map(v => (
          <Avatar key={v.id} name={v.name} image={v.image} className="size-7 text-[10px] ring-2 ring-white" />
        ))}
      </span>
      <span>{names.join(others ? ", " : " and ")}{others > 0 && ` and ${others} more`}</span>
    </span>
  );
}

function Story({ story, featured = false }: { story: StoryRowView; featured?: boolean }) {
  const topic = story.tags[0];
  const Heading = featured ? "h2" : "h3";
  return (
    <article className={featured
      ? "relative rounded-2xl border border-[#dce1fc] bg-[#f4f6ff] p-5 sm:p-6"
      : "relative border-b border-[#e7e8ed] py-6 sm:pr-12"}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-[#666d7c]">
        {featured && <span className="font-semibold text-[#4054db]">In focus</span>}
        {topic && <Link href={`/topics/${encodeURIComponent(topic.id)}`} className="relative z-10 font-medium hover:underline">{topic.name}</Link>}
        {story.latestAt && <time dateTime={story.latestAt}>{new Date(story.latestAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}</time>}
      </div>
      <Heading className={featured
        ? "mt-3 max-w-[680px] text-balance text-[22px] leading-tight font-semibold tracking-tight sm:text-[26px]"
        : "mt-1.5 text-lg leading-snug font-semibold tracking-tight sm:text-[19px]"}>
        <Link href={storyHref(story.id)} className="after:absolute after:inset-0 after:rounded-xl hover:text-[#4054db]">
          {story.question || story.title}
        </Link>
      </Heading>
      {featured && story.headline && <p className="mt-3 max-w-[680px] leading-relaxed text-[#50576a]">{story.headline}</p>}
      <div className={`flex flex-wrap items-center justify-between gap-4 text-sm text-[#606779] ${featured ? "mt-6" : "mt-3"}`}>
        <Byline story={story} />
        {featured && <span aria-hidden className="font-semibold text-[#4054db]">Read story →</span>}
      </div>
    </article>
  );
}

async function moreStories(cursor: string) {
  "use server";
  const { stories, next } = await listStories({ list: "all", cursor, limit: 12 });
  return { rows: stories.map(story => ({ id: story.id, content: <Story story={story} /> })), next };
}

export default async function TopicsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const { q, after, list } = await searchParams;
  const query = (Array.isArray(q) ? q[0] : q)?.trim();
  if (query) redirect(`/search?${new URLSearchParams({ q: query })}`);
  const cursor = Array.isArray(after) ? after[0] : after;
  if (list) redirect(topicsHref(list === "all" ? cursor : null));

  const [{ stories, next }, trending] = await Promise.all([
    listStories({ list: "all", cursor, limit: 12 }),
    listTopics({ days: 7, limit: 4 }),
  ]);
  const lead = cursor ? undefined : stories.find(s => s.question && s.people >= 2) ?? stories[0];
  const rest = stories.filter(s => s !== lead);
  return (
    <div className="min-h-screen bg-white text-[#171923]">
      <div className="mx-auto max-w-[900px] px-5 py-8 sm:px-10 sm:py-11">
        <h1 className="mb-5 text-3xl font-semibold tracking-tight">Topics</h1>
        {trending.length > 0 && (
          <nav aria-label="Trending topics" className="mb-6">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold tracking-tight">Trending topics</h2>
              <span className="text-xs text-ink-soft">Past 7 days</span>
            </div>
            <ul className="grid grid-cols-2 gap-2 md:grid-cols-4">
              {trending.map(topic => (
                <li key={topic.id}>
                  <Link
                    href={`/topics/${encodeURIComponent(topic.id)}?days=7`}
                    className="flex h-full items-center gap-2 rounded-[12px] border border-line px-2.5 py-3 transition-colors hover:border-accent hover:text-accent"
                  >
                    {topic.image ? (
                      <Avatar name={topic.name} image={topic.image} person={false} className="size-8 text-xs" />
                    ) : (
                      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent-chip font-semibold text-accent">#</span>
                    )}
                    <span className="min-w-0">
                      <span className="block text-sm leading-tight font-semibold wrap-anywhere">{topic.name}</span>
                      <span className="mt-0.5 block text-xs text-ink-soft">{topic.people} {topic.people === 1 ? "voice" : "voices"}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {lead && <Story story={lead} featured />}
        {rest.length > 0 && (
          <section>
            <h2 className="mt-7 border-b border-[#e7e8ed] pb-3 text-lg font-semibold">Latest stories</h2>
            {rest.map(story => <Story key={story.id} story={story} />)}
            {next && <InfiniteList key={next} cursor={next} initialIds={stories.map(s => s.id)} loadAction={moreStories} />}
          </section>
        )}
        {!stories.length && <p>{cursor ? "No more stories." : "No stories yet."}</p>}
      </div>
    </div>
  );
}
