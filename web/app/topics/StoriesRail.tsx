import Link from "next/link";
import { SIDES, SIDE_ORDER } from "@/components/StanceSplit";
import { StoryPulse, plural } from "@/components/StoryRow";
import { listStories } from "@/lib/stories";
import { storyHref } from "@/lib/story-tabs";
import { compareHref, listDebates } from "@/lib/voices";

const CARD = "overflow-hidden rounded-[18px] border border-line bg-bg pb-2";
const HEAD = "flex flex-wrap items-baseline justify-between gap-x-2 px-5 pt-4 pb-1";

/** The timeline beside this is ordered by time; this ranks the open stories by momentum, so a reader sees what is growing. */
export async function FastestGrowing() {
  const { stories } = await listStories({ list: "trending" });
  if (!stories.length) return null;
  // With no claim in the last 24h nothing is growing, and the same ranking falls back to heat alone.
  const active = stories.some(story => story.today.claims > 0);
  return (
    <section className={CARD}>
      <div className={HEAD}>
        <h2 className="text-xl font-semibold tracking-tight">{active ? "Fastest growing" : "Most active"}</h2>
        <span className="text-xs text-ink-soft">{active ? "Last 24h" : "Nothing new in 24h"}</span>
      </div>
      <ol>
        {stories.slice(0, 5).map((story, i) => (
          <li key={story.id}>
            <Link href={storyHref(story.id)} className="group flex gap-3 px-5 py-3 transition-colors hover:bg-surface">
              <span className="w-3.5 shrink-0 text-ink-faint tabular-nums">{i + 1}</span>
              <span className="min-w-0">
                <span className="line-clamp-3 leading-snug font-semibold tracking-tight group-hover:text-accent">{story.question || story.title}</span>
                <span className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-soft">
                  <StoryPulse story={story} />
                  {story.people ? plural(story.people, "voice") : plural(story.sources, "source")}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Topics with people on both sides, most contested first: how many lean each way, linked to the two sides compared. */
export async function Disagreements() {
  const debates = (await listDebates(1)).slice(0, 4);
  if (!debates.length) return null;
  return (
    <section className={CARD}>
      <div className={HEAD}>
        <h2 className="text-xl font-semibold tracking-tight">Where people disagree</h2>
        <span className="text-xs text-ink-soft">Past 30 days</span>
      </div>
      <ul>
        {debates.map(({ topic, counts }) => (
          <li key={topic.id}>
            <Link href={compareHref(topic.id)} aria-label={`${topic.name}: ${counts.bullish} bullish, ${counts.bearish} bearish`}
              className="group block px-5 py-3 transition-colors hover:bg-surface">
              <span className="block font-semibold tracking-tight wrap-anywhere group-hover:text-accent">{topic.name}</span>
              <span className="mt-1.5 flex justify-between font-mono text-[11px] font-semibold tracking-wider uppercase">
                {SIDE_ORDER.map(side => <span key={side} className={SIDES[side].text}>{counts[side]} {SIDES[side].label}</span>)}
              </span>
              <span className="mt-1 flex gap-[3px]">
                {SIDE_ORDER.map(side => <span key={side} className={`h-1.5 rounded-full ${SIDES[side].bar}`} style={{ flexGrow: counts[side] }} />)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <Link href="/compare" className="block px-5 py-2.5 text-sm font-medium text-accent hover:bg-surface">See both sides →</Link>
    </section>
  );
}
