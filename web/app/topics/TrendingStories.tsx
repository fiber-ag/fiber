import Link from "next/link";
import { StoryImage } from "@/components/StoryImage";
import { Avatar } from "@/components/Avatar";
import { formatAgo } from "@/lib/format";
import { landingStories } from "@/lib/landing-data";
import { listStories } from "@/lib/stories";
import { storyHref } from "@/lib/story-tabs";

export async function TrendingStories({ exclude }: { exclude?: string }) {
  const { stories } = await listStories({ list: "trending" });
  const highlights = await landingStories(stories.filter(s => s.id !== exclude).slice(0, 3));
  if (!highlights.length) return null;
  const now = Date.now();
  return (
    <section className="overflow-hidden rounded-[18px] border border-line bg-white pb-2 max-lg:hidden">
      <h2 className="px-5 pt-4 pb-1 text-xl font-semibold tracking-tight">Trending stories</h2>
      <ul>
        {highlights.map(story => {
          const topic = story.tags[0];
          return (
            <li key={story.id}>
              <Link href={storyHref(story.id)} className="group flex items-center justify-between gap-3 px-5 py-3 transition-colors hover:bg-surface">
                <div className="min-w-0">
                  <h3 className="line-clamp-3 leading-snug font-semibold tracking-tight group-hover:text-accent">{story.title}</h3>
                  <p className="mt-1 text-xs text-ink-soft">
                    {story.latestAt && <time dateTime={story.latestAt}>{formatAgo(story.latestAt, now)} · </time>}
                    {story.people ? `${story.people} ${story.people === 1 ? "voice" : "voices"}` : `${story.sources} sources`}
                  </p>
                </div>
                <StoryImage src={story.images} className="size-14 shrink-0 rounded-[12px]"
                  fallback={topic && <Avatar name={topic.name} image={topic.image} person={false} className="size-14 text-sm" />} />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
