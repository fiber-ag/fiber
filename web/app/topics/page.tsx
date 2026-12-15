import { Fragment } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { InfiniteList } from "@/components/InfiniteList";
import { MoveChips, StoryVoices, plural } from "@/components/StoryRow";
import { Disagreements, FastestGrowing } from "./StoriesRail";
import { listTopics } from "@/lib/people";
import { listStories, topicsHref, type StoryRowView } from "@/lib/stories";
import { storyHref } from "@/lib/story-tabs";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
/** The UTC calendar day of a timestamp or of a list cursor, which starts with the last story's timestamp. */
const dayOf = (iso: string | null | undefined) => iso?.slice(0, 10) ?? "";
const DAY = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
const TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });

function DayHeading({ day }: { day: string }) {
  const now = Date.now();
  const name = day === dayOf(new Date(now).toISOString()) ? "Today · " : day === dayOf(new Date(now - 86400000).toISOString()) ? "Yesterday · " : "";
  return (
    <h2 className="mt-7 flex items-baseline justify-between text-[13px] font-semibold">
      <span>{name}{DAY.format(new Date(`${day}T00:00:00Z`))}</span>
      <span className="text-xs font-normal text-ink-faint">Times in UTC</span>
    </h2>
  );
}

/** One entry on the day's time rail: when the story last moved, what it is, who is in it and what the market did. */
function Story({ story }: { story: StoryRowView }) {
  return (
    <article className="relative pl-[68px] before:absolute before:inset-y-0 before:left-[52px] before:w-px before:bg-line sm:pl-[86px] sm:before:left-[66px]">
      {story.latestAt && (
        <time dateTime={story.latestAt} className="absolute top-[22px] left-0 w-10 text-right text-[12.5px] text-ink-faint tabular-nums sm:w-[52px]">
          {TIME.format(new Date(story.latestAt))}
        </time>
      )}
      <span aria-hidden className="absolute top-[26px] left-[48px] size-[9px] rounded-full border-2 border-accent bg-bg sm:left-[62px]" />
      <div className="border-b border-line py-5">
        <h3 className="text-lg leading-snug font-semibold tracking-tight sm:text-[19px]">
          <Link href={storyHref(story.id)} className="after:absolute after:inset-0 hover:text-accent">
            {story.question || story.title}
          </Link>
        </h3>
        {story.headline && <p className="mt-1.5 line-clamp-2 max-w-[680px] text-[14.5px] leading-relaxed text-ink-soft">{story.headline}</p>}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
          {story.moves.length > 0 && <div className="relative z-10"><MoveChips moves={story.moves} /></div>}
          <StoryVoices voices={story.voices} people={story.people} />
          <span className="text-ink-faint tabular-nums">{plural(story.sources, "source")}</span>
        </div>
      </div>
    </article>
  );
}

/** Stories as rail entries, with a heading wherever the day changes from the story before; `prev` is the day the list left off on. */
function timeline(stories: StoryRowView[], prev: string) {
  return stories.map(story => {
    const day = dayOf(story.latestAt);
    const heading = day && day !== prev ? <DayHeading day={day} /> : null;
    prev = day || prev;
    return { id: story.id, content: <>{heading}<Story story={story} /></> };
  });
}

async function moreStories(topic: string | null, cursor: string) {
  "use server";
  const { stories, next } = await listStories(topic ? { list: "topic", topic, cursor, limit: 12 } : { list: "all", cursor, limit: 12 });
  return { rows: timeline(stories, dayOf(cursor)), next };
}

export default async function StoriesPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const query = first(params.q)?.trim();
  if (query) redirect(`/search?${new URLSearchParams({ q: query })}`);
  const cursor = first(params.after);
  if (params.list) redirect(topicsHref(first(params.list) === "all" ? cursor : null));
  const topic = first(params.topic) || null;

  const [{ stories, next }, topics] = await Promise.all([
    listStories(topic ? { list: "topic", topic, cursor, limit: 12 } : { list: "all", cursor, limit: 12 }),
    listTopics({ days: 7, limit: 6 }),
  ]);
  const chips = [{ id: null as string | null, name: "All" }, ...topics];
  return (
    <div className="min-h-screen bg-bg text-ink">
      <div className="mx-auto grid max-w-[900px] gap-x-10 px-4 py-8 sm:px-[4%] sm:py-11 lg:max-w-[1490px] lg:grid-cols-[minmax(0,1fr)_minmax(320px,400px)] xl:gap-x-14">
        <section className="min-w-0">
          <h1 className="mb-4 text-3xl font-semibold tracking-tight">Stories</h1>
          <nav aria-label="Filter stories by topic" className="flex flex-wrap gap-2">
            {chips.map(chip => (
              <Link key={chip.id ?? "all"} href={chip.id ? `/topics?${new URLSearchParams({ topic: chip.id })}` : "/topics"}
                aria-current={chip.id === topic ? "page" : undefined}
                className={`rounded-full border px-3 py-1 text-[13px] transition-colors ${chip.id === topic ? "border-ink bg-ink text-bg" : "border-line text-ink-soft hover:bg-surface hover:text-ink"}`}>
                {chip.name}
              </Link>
            ))}
          </nav>
          {timeline(stories, dayOf(cursor)).map(row => <Fragment key={row.id}>{row.content}</Fragment>)}
          {next && <InfiniteList key={topic ?? "all"} cursor={next} initialIds={stories.map(s => s.id)} loadAction={moreStories.bind(null, topic)} />}
          {!stories.length && <p className="mt-6 text-ink-soft">{cursor ? "No more stories." : "No stories yet."}</p>}
        </section>
        <aside className="mt-6 space-y-5 lg:sticky lg:top-24 lg:mt-0 lg:max-h-[calc(100dvh-7rem)] lg:self-start lg:overflow-y-auto">
          <FastestGrowing />
          <Disagreements />
        </aside>
      </div>
    </div>
  );
}
