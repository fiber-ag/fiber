import Link from "next/link";
import { formatAgo, withoutSpeaker } from "@/lib/format";
import { landingOf, type LandingStory } from "@/lib/landing";
import { storyListHref, type FollowedStory } from "@/lib/stories";
import { Avatar } from "./Avatar";
import { ActivityChart, LeadCarousel, TagGrid } from "./LandingClient";
import { Label } from "./Page";
import { StoryFollowButton } from "./Prefs";
import { followIds, plural, StoryVoices } from "./StoryRow";
import { StoryImage } from "./StoryImage";

const LEAD = 4;
const RAIL = 5;
const storyHref = (s: { id: string }) => `/stories/${s.id}`;
const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const week = (s: LandingStory) => s.daily.reduce((a, b) => a + b, 0);

/** A week of claims as a line, scaled to its own peak; `area` fills under it. Shape only: counts are printed beside it. */
function Spark({ daily, className, area = false }: { daily: number[]; className: string; area?: boolean }) {
  const max = Math.max(1, ...daily);
  const last = Math.max(1, daily.length - 1);
  const line = daily.map((n, i) => `${i ? "L" : "M"}${(i / last) * 100},${92 - (n / max) * 84}`).join("");
  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" className={className} aria-hidden>
      {area && <path d={`${line}L100,100L0,100Z`} fill="currentColor" fillOpacity={0.12} />}
      <path d={line} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Up to two named people in the story, each with their latest claim in it as filed (a paraphrase, so no quotation marks). */
function Perspectives({ story: s, now }: { story: LandingStory; now: number }) {
  return (
    <div className="min-w-0 p-4 sm:p-5">
      <Label>Who is talking</Label>
      {s.perspectives.length ? (
        <ul className="mt-2 space-y-3">
          {s.perspectives.map((p) => {
            const href = `/people/${encodeURIComponent(p.person.id)}`;
            return (
              <li key={p.person.id} className="flex gap-3 max-sm:[&:nth-child(n+2)]:hidden">
                <Link href={href} className="shrink-0" tabIndex={-1} aria-hidden>
                  <Avatar name={p.person.name} image={p.person.image} className="size-8 text-[11px]" />
                </Link>
                <div className="min-w-0">
                  <p className="text-[13.5px]">
                    <Link href={href} className="font-medium text-ink hover:underline">{p.person.name}</Link>
                    <span className="text-ink-faint"> · {formatAgo(p.claim.at, now)}</span>
                  </p>
                  <Link href={`/claims/${p.claim.id}`} className="mt-0.5 line-clamp-2 text-[14px] sm:line-clamp-3 sm:text-[14.5px] leading-snug text-ink-soft hover:text-ink hover:underline">
                    {withoutSpeaker(p.claim.statement, p.person.name)}
                  </Link>
                </div>
              </li>
            );
          })}
        </ul>
      ) : s.voices.length ? (
        <div className="mt-3 text-[13.5px]"><StoryVoices voices={s.voices} people={s.people} /></div>
      ) : (
        <p className="mt-3 text-[14px] leading-relaxed text-ink-soft">
          {plural(s.sources, "source")} reported {plural(s.claims, "statement")} about this story.
        </p>
      )}
      {s.people > 0 && s.perspectives.length > 0 && (
        <Link href={`${storyHref(s)}?tab=opinions`} className="mt-2 inline-block text-[13px] font-medium text-accent hover:underline">
          {people(s.people)} · {plural(s.claims, "statement")} in this story →
        </Link>
      )}
    </div>
  );
}

/** The lead story: its title, summary, counts and follow, then who is saying what beside its week of activity. */
function Lead({ story: s, also, asOf }: { story: LandingStory; also: string[]; asOf: number }) {
  const tag = s.tags[0];
  return (
    <article className="flex h-full flex-col">
      <div className="gap-5 p-4 sm:flex sm:p-5">
        {s.images.length > 0 && (
          <StoryImage src={s.images} eager className="hidden sm:block float-right mb-1 ml-3 size-[72px] shrink-0 self-start sm:order-last sm:m-0 sm:aspect-[4/3] sm:h-auto sm:w-[200px] xl:w-[216px]" />
        )}
        <div className="min-w-0 flex-1">
          {tag && (
            <Link href={`/topics/${encodeURIComponent(tag.id)}`} className="font-mono text-[11.5px] tracking-[0.06em] text-accent uppercase hover:underline">
              {tag.name}
            </Link>
          )}
          <h2 className="mt-1 line-clamp-3 text-[21px] sm:line-clamp-3 leading-[1.15] font-medium tracking-[-0.02em] text-ink sm:text-[30px]">
            <Link href={storyHref(s)} className="decoration-1 underline-offset-4 hover:underline">{s.question || s.title}</Link>
          </h2>
          {s.headline && <p className="clear-both mt-2 line-clamp-3 max-w-[640px] text-[15px] leading-relaxed text-ink-soft">{s.headline}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-x-2 sm:gap-x-4 gap-y-2 text-[13px] text-ink-soft tabular-nums">
            <StoryFollowButton id={s.id} title={s.title} also={also} compact />
            <span>{plural(s.sources, "source")}</span>
            <Link href={storyHref(s)} className="font-medium text-accent hover:underline">Read story →</Link>
          </div>
        </div>
      </div>
      <div className="flex flex-col border-t border-line sm:flex-col-reverse">
        <Perspectives story={s} now={asOf} />
        <ActivityChart storyId={s.id} daily={s.daily} asOf={s.asOf ?? asOf}
          preview={<Spark daily={s.daily} className="h-6 w-20 text-accent" area />} />
      </div>
    </article>
  );
}

/** A rail row: rank, title, the last 24h's counts and the week's shape. */
function Ranked({ story: s }: { story: LandingStory }) {
  return (
    <Link href={storyHref(s)} className="group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-surface">
      <span aria-hidden className="w-4 shrink-0 pt-px text-[13px] font-medium text-ink-faint tabular-nums before:content-[counter(rank)]" />
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-[14px] leading-snug font-medium text-ink group-hover:underline">{s.title}</span>
        <span className="mt-1 block text-[12.5px] text-ink-faint tabular-nums">
          {plural(s.today.sources, "source")}
        </span>
      </span>
      <strong className="text-[18px] font-medium tabular-nums text-accent">{s.today.claims}<span className="sr-only"> statements in 24 hours</span></strong>
    </Link>
  );
}

/** Stands in for a missing or broken picture with the story's own topic and week of activity. */
function NoImage({ story: s }: { story: LandingStory }) {
  const n = week(s);
  return (
    <div className="relative flex size-full flex-col justify-between overflow-hidden bg-accent-chip p-4 text-accent">
      {s.tags[0] && <span className="relative line-clamp-2 text-[20px] leading-tight font-light tracking-[-0.01em]">{s.perspectives[0]?.person.name ?? people(s.people)}</span>}
      <Spark daily={s.daily} area className="absolute inset-x-0 bottom-0 h-3/5 w-full opacity-70" />
      <span className="relative mt-auto font-mono text-[11px] tracking-[0.06em] uppercase">{n ? `${plural(n, "statement")} in 7 days` : "No statements in 7 days"}</span>
    </div>
  );
}

/** A grid card: the article's picture, topic, title, who is talking, sources and a follow. The whole card opens the story. */
function Card({ story: s, also }: { story: LandingStory; also: string[] }) {
  const tag = s.tags[0];
  const fallback = <NoImage story={s} />;
  return (
    <article className="group/card relative flex h-full flex-col overflow-hidden rounded-xl border border-line bg-bg transition-colors hover:border-ink-faint/60 focus-within:border-ink-faint/60">
      <div className="aspect-[2/1] overflow-hidden border-b border-line bg-sunk">
        {s.images.length ? <StoryImage src={s.images} fallback={fallback} className="size-full rounded-none!" /> : fallback}
      </div>
      <div className="flex flex-1 flex-col px-4 pt-3 pb-3.5">
        {tag && <p className="truncate font-mono text-[11px] tracking-[0.06em] text-accent uppercase">{tag.name}</p>}
        <h3 className="mt-1 line-clamp-3 text-[15.5px] leading-snug font-medium tracking-[-0.01em] text-ink">
          <Link href={storyHref(s)} className="after:absolute after:inset-0 group-hover/card:underline">{s.question || s.title}</Link>
        </h3>
        <div className="mt-auto pt-2 text-[12.5px]">
          {s.perspectives[0] ? (
            <p className="line-clamp-3 text-sm leading-snug text-ink-soft">
              <b className="font-medium">{s.perspectives[0].person.name}</b> · {withoutSpeaker(s.perspectives[0].claim.statement, s.perspectives[0].person.name)}
            </p>
          ) : <p className="line-clamp-2 text-sm text-ink-soft">{s.headline}</p>}
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-3">
            <span className="truncate text-ink-faint tabular-nums">{plural(s.sources, "source")} · {plural(s.claims, "statement")}</span>
            <StoryFollowButton id={s.id} title={s.title} also={also} compact />
          </div>
        </div>
      </div>
    </article>
  );
}

/**
 * Trending as a front page: the lead stories one at a time beside the most-discussed rail, then every other story as a
 * picture grid filtered by its tags. `asOf` is when the counts were read; the activity windows end there.
 */
export function Landing({ stories, followed, asOf }: { stories: LandingStory[]; followed: FollowedStory[]; asOf: number }) {
  const ids = followIds(followed);
  const also = (s: LandingStory) => ids.get(s.id) ?? [];
  const { featured, ranked, grid, filters } = landingOf(stories, LEAD);
  return (
    <>
      <LeadCarousel
        all={storyListHref("all")}
        show={RAIL}
        slides={featured.map((s) => ({ id: s.id, title: s.question || s.title, node: <Lead story={s} also={also(s)} asOf={asOf} /> }))}
        ranked={ranked.slice(0, RAIL + 1).map((s) => ({ id: s.id, node: <Ranked story={s} /> }))}
      />
      {grid.length > 0 && (
        <section aria-labelledby="more-stories" className="mt-5">
          <TagGrid
            title={<h2 id="more-stories" className="shrink-0 text-[19px] font-medium tracking-[-0.01em] text-ink">Filter more stories</h2>}
            filters={filters}
            cards={grid.map((s) => ({ id: s.id, tags: s.tags, node: <Card story={s} also={also(s)} /> }))}
          />
        </section>
      )}
    </>
  );
}
