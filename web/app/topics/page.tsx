import Link from "next/link";
import { redirect } from "next/navigation";
import { InfiniteList } from "@/components/InfiniteList";
import { Avatar } from "@/components/Avatar";
import { TrendingTopics } from "@/components/TrendingTopics";
import { TrendingStories } from "./TrendingStories";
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

export default async function StoriesPage({ searchParams }: { searchParams: Promise<Params> }) {
  const { q, after, list } = await searchParams;
  const query = (Array.isArray(q) ? q[0] : q)?.trim();
  if (query) redirect(`/search?${new URLSearchParams({ q: query })}`);
  const cursor = Array.isArray(after) ? after[0] : after;
  if (list) redirect(topicsHref(list === "all" ? cursor : null));

  const { stories, next } = await listStories({ list: "all", cursor, limit: 12 });
  const lead = cursor ? undefined : stories.find(s => s.question && s.people >= 2) ?? stories[0];
  const rest = stories.filter(s => s !== lead);
  return (
    <div className="min-h-screen bg-white text-[#171923]">
      <div className="mx-auto grid max-w-[900px] gap-x-10 px-5 py-8 sm:px-10 lg:max-w-[1232px] lg:grid-cols-[minmax(0,1.85fr)_minmax(320px,1fr)]">
        <div>
          <h1 className="mb-5 text-3xl font-semibold tracking-tight">Stories</h1>
          {lead && <Story story={lead} featured />}
        </div>
        <aside className="mt-6 space-y-5 lg:sticky lg:top-24 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0 lg:max-h-[calc(100dvh-7rem)] lg:self-start lg:overflow-y-auto">
          <TrendingStories exclude={lead?.id} />
          <TrendingTopics />
        </aside>
        {rest.length > 0 && (
          <section className="lg:col-start-1">
            <h2 className="mt-7 border-b border-[#e7e8ed] pb-3 text-lg font-semibold">Latest stories</h2>
            {rest.map(story => <Story key={story.id} story={story} />)}
            {next && <InfiniteList key="stories" cursor={next} initialIds={stories.map(s => s.id)} loadAction={moreStories} />}
          </section>
        )}
        {!stories.length && <p>{cursor ? "No more stories." : "No stories yet."}</p>}
      </div>
    </div>
  );
}
