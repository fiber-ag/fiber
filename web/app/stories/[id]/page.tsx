import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { CitePeek } from "@/components/CitePeek";
import { ClaimCard } from "@/components/ClaimCard";
import { Box, Empty, Label, OutLink, Page, PageTabs, SubTitle } from "@/components/Page";
import { StoryFollowButton } from "@/components/Prefs";
import { followIds, MoveCharts, plural, StoryPulse, StoryTags, StoryVoices } from "@/components/StoryRow";
import type { ClaimView } from "@/lib/claims";
import { entityHref, idType, withoutSpeaker } from "@/lib/format";
import { readPrefs } from "@/lib/prefs-server";
import { followedStories, getStory } from "@/lib/stories";
import {
  opinionsOf, parseStoryTab, peekOf, predictionsOf, sourcesOf, storyHref, STORY_TABS, timelineOf, type Attributed, type Peek, type StoryTab, type View,
} from "@/lib/story-tabs";
export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
type Found = NonNullable<Awaited<ReturnType<typeof getStory>>>;
type Brief = NonNullable<Found["brief"]>;

const STANCE = {
  bullish: { title: "Bullish", text: "text-bull", mark: "bg-bull/12" },
  bearish: { title: "Bearish", text: "text-bear", mark: "bg-bear/12" },
  neutral: { title: "Neutral", text: "text-ink-soft", mark: "bg-sunk" },
} as const;

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const when = (iso: string) =>
  `${new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, ${iso.slice(11, 16)} UTC`;

/** The view's text with its point marked, so a skimming reader catches the gist; text without a point renders plain. */
function WithPoint({ text, point, mark }: { text: string; point?: string; mark: string }) {
  const at = point ? text.indexOf(point) : -1;
  if (!point || at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className={`rounded-[3px] px-0.5 font-medium text-ink [box-decoration-break:clone] ${mark}`}>{point}</mark>
      {text.slice(at + point.length)}
    </>
  );
}

/** The peek for a brief line from the claims it cites. */
type PeekFor = (ids: string[]) => Peek | null;

function Section({ title, children, end }: { title: string; children: React.ReactNode; end?: React.ReactNode }) {
  return (
    <section className="mt-8 first:mt-0">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <SubTitle>{title}</SubTitle>
        {end}
      </div>
      {children}
    </section>
  );
}

/**
 * One claim as said: who (a person, else the outlet), when, the statement, and the verbatim quote under the source it
 * came from. A claim with no quote kept shows no quotation marks.
 */
function Said({ a, time = false }: { a: Attributed; time?: boolean }) {
  const who = a.speaker;
  const href = who?.entity_id ? entityHref({ id: who.entity_id, type: idType(who.entity_id) }) : null;
  const name = who?.name ?? a.source?.name ?? "Unattributed";
  return (
    <div className="flex gap-3">
      {href ? (
        <Link href={href} className="shrink-0"><Avatar name={name} image={who?.image ?? null} person={idType(who!.entity_id!) === "person"} className="size-8 text-[11px]" /></Link>
      ) : (
        <Avatar name={name} image={null} person={!!who} className="size-8 shrink-0 text-[11px]" />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px]">
          {href ? <Link href={href} className="font-medium text-ink hover:underline">{name}</Link> : <span className="font-medium text-ink">{name}</span>}
          <span className="text-ink-faint"> · {time ? when(a.at) : day(a.at)}</span>
        </p>
        <Link href={`/claims/${a.claim}`} className="mt-0.5 block text-[15px] leading-relaxed text-ink hover:underline">
          {withoutSpeaker(a.statement, who?.name)}
        </Link>
        {a.quote && <blockquote className="mt-2 border-l border-ink-faint/60 pl-3 text-[14px] leading-relaxed text-ink-soft">
          {a.source && a.source.kind !== "stream" && <span className="block text-[12px] text-ink-faint">From {a.source.name}</span>}
          “{a.quote}”
        </blockquote>}
        {a.source && (
          <OutLink href={a.source.url} className="mt-1.5 text-[13px]">
            {a.source.name}{a.source.kind === "stream" ? ` · ${when(a.source.at)}` : ""}
          </OutLink>
        )}
      </div>
    </div>
  );
}

const SaidList = ({ items, time }: { items: Attributed[]; time?: boolean }) => (
  <Box>
    <ul className="divide-y divide-line">
      {items.map((a) => (
        <li key={a.claim} className="px-4 py-4 sm:px-5"><Said a={a} time={time} /></li>
      ))}
    </ul>
  </Box>
);

function Overview({ found, brief, href, peek }: { found: Found; brief: Brief | null; href: (t: StoryTab) => string; peek: PeekFor }) {
  const { story, claims } = found;
  const latest = timelineOf(claims).flatMap((d) => d.said).slice(-3).reverse();
  const split = brief ? (["bullish", "bearish", "neutral"] as const).map((s) => [s, brief.views.filter((v) => v.stance === s).length] as const).filter(([, n]) => n) : [];
  return (
    <div className="max-w-[860px]">
      <Section title="What happened">
        {brief?.timeline.length ? (
          <ol className="space-y-3">
            {brief.timeline.map((t, i) => (
              <li key={i} className="grid grid-cols-[6.5rem_1fr] gap-3 text-[15px] leading-relaxed">
                <time className="text-ink-faint tabular-nums">{t.date}</time>
                <p className="text-ink"><CitePeek peek={peek(t.claims)}>{t.text}</CitePeek></p>
              </li>
            ))}
          </ol>
        ) : (
          <>
            <p className="mb-3 text-[14.5px] text-ink-soft">
              No summary yet. The latest of what was said, as said; <Link href={href("timeline")} className="font-medium text-accent hover:underline">see the whole timeline</Link>.
            </p>
            <SaidList items={latest} />
          </>
        )}
      </Section>

      <Section title="Conversation activity">
        <p className="text-[15px] leading-relaxed text-ink">
          {plural(story.claims, "claim")} from {plural(story.sources, "source")}
          {story.people ? `, voiced by ${story.people} ${story.people === 1 ? "person" : "people"}` : ""} over {plural(story.day, "day")}
          {story.today.claims ? `. ${story.today.claims} in the last 24 hours` : ". None in the last 24 hours"}.
          {split.length > 0 && (
            <>
              {" "}Views on record:{" "}
              <Link href={href("opinions")} className="text-accent hover:underline">
                {split.map(([s, n]) => `${n} ${STANCE[s].title.toLowerCase()}`).join(", ")}
              </Link>.
            </>
          )}
        </p>
      </Section>

      {brief && brief.open_questions.length > 0 && (
        <Section title="Open questions">
          <ul className="list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed text-ink">
            {brief.open_questions.map((q, i) => <li key={i}><CitePeek peek={peek(q.claims)}>{q.text}</CitePeek></li>)}
          </ul>
        </Section>
      )}
    </div>
  );
}

function ViewItem({ v, mark, peek }: { v: View; mark: string; peek: PeekFor }) {
  return (
    <li className="py-4 first:pt-0">
      <p className="text-[15.5px] leading-relaxed text-ink">
        <CitePeek peek={peek(v.cites)}><WithPoint text={v.text} point={v.point} mark={mark} /></CitePeek>
      </p>
      {v.said.length > 0 && (
        <ul className="mt-3 space-y-4 border-l border-line pl-4">
          {v.said.map((a) => <li key={a.claim}><Said a={a} /></li>)}
        </ul>
      )}
    </li>
  );
}

function Opinions({ brief, claims, peek }: { brief: Brief | null; claims: ClaimView[]; peek: PeekFor }) {
  const { stances, others } = opinionsOf(brief, claims);
  if (!stances.length && !others.length) return <Empty>No one on record has said anything about this story in their own name yet.</Empty>;
  return (
    <div className="max-w-[860px]">
      {stances.map(({ stance, views }) => (
        <Section key={stance} title={STANCE[stance].title}>
          <ul className="divide-y divide-line">{views.map((v, i) => <ViewItem key={i} v={v} mark={STANCE[stance].mark} peek={peek} />)}</ul>
        </Section>
      ))}
      {others.length > 0 && (
        <Section title={stances.length ? "Other voices" : "Voices, not yet sorted by stance"}>
          <SaidList items={others} />
        </Section>
      )}
    </div>
  );
}

function Timeline({ claims }: { claims: ClaimView[] }) {
  const days = timelineOf(claims);
  return (
    <ol className="max-w-[860px] space-y-6">
      {days.map((d) => (
        <li key={d.day}>
          <Label className="mb-2">{day(`${d.day}T00:00:00Z`)}</Label>
          <SaidList items={d.said} time />
        </li>
      ))}
    </ol>
  );
}

function Predictions({ claims }: { claims: ClaimView[] }) {
  const list = predictionsOf(claims);
  if (!list.length) return <Empty>No one has made a prediction in this story yet.</Empty>;
  return (
    <div className="max-w-[860px] divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg px-5">
      {list.map((c) => <ClaimCard key={c.id} claim={c} />)}
    </div>
  );
}

function Sources({ claims }: { claims: ClaimView[] }) {
  const list = sourcesOf(claims);
  if (!list.length) return <Empty>No source on record for this story.</Empty>;
  return (
    <Box className="max-w-[960px]">
      <ul className="divide-y divide-line">
        {list.map((s) => (
          <li key={`${s.url} ${s.at}`} className="grid gap-x-4 gap-y-1 px-4 py-3 sm:grid-cols-[9.5rem_minmax(0,1fr)_auto] sm:items-baseline sm:px-5">
            <time dateTime={s.at} className="text-[13px] text-ink-faint tabular-nums">{when(s.at)}</time>
            <div className="min-w-0">
              <OutLink href={s.url} className="max-w-full text-[14.5px]"><span className="truncate">{s.title || s.name}</span></OutLink>
              <p className="text-[13px] text-ink-soft">
                {s.name}{s.kind === "stream" ? " · recording" : ""}{s.relayed ? " · relays an earlier report" : ""}
              </p>
            </div>
            <span className="text-[13px] text-ink-faint tabular-nums">{plural(s.claims.length, "claim")}</span>
          </li>
        ))}
      </ul>
    </Box>
  );
}

/** A story: its overview, who holds which view, how it unfolded, the predictions made, and every source; one tab each. */
export default async function StoryPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const id = (await params).id;
  const raw = (await searchParams).tab;
  const tab = parseStoryTab(Array.isArray(raw) ? raw[0] : raw);
  const [found, prefs] = await Promise.all([getStory(id), readPrefs()]);
  if (!found) notFound();
  if (found.story.id !== id) redirect(storyHref(found.story.id, tab));
  const { story, brief, claims, cited, moves } = found;
  const also = followIds(await followedStories(prefs.stories)).get(story.id) ?? [];
  const href = (t: StoryTab) => storyHref(story.id, t);
  const byId = new Map([...claims, ...cited].map((c) => [c.id, c]));
  const peek: PeekFor = (ids) => peekOf(ids, byId, found.articles);

  return (
    <Page>
      <div className="flex items-center gap-3">
        <Label>
          <Link href="/topics" className="hover:text-ink">Topics</Link>
          <span className="mx-3">/</span>
          Story
        </Label>
        <span className="ml-auto"><StoryFollowButton id={story.id} title={story.title} also={also} /></span>
      </div>
      <h1 className="mt-2 max-w-[1000px] text-[28px] leading-tight font-light tracking-[-0.02em] text-ink sm:text-[30px]">{story.title}</h1>
      {brief?.headline && <p className="mt-2 max-w-[900px] text-[17px] leading-relaxed text-ink-soft">{brief.headline}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
        <StoryPulse story={story} />
        <StoryVoices voices={story.voices} people={story.people} />
        <StoryTags tags={story.tags} />
        <span className="text-ink-faint tabular-nums">day {story.day} · {plural(story.claims, "claim")} · {plural(story.sources, "source")}</span>
      </div>

      <PageTabs label="Story sections" tabs={STORY_TABS.map((t) => ({ href: href(t.id), label: t.label, on: t.id === tab }))} />

      <div className={tab === "overview" && moves.length ? "grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,1fr)_288px]" : ""}>
        <div className="min-w-0">
          {tab === "overview" && <Overview found={found} brief={brief} href={href} peek={peek} />}
          {tab === "opinions" && <Opinions brief={brief} claims={claims} peek={peek} />}
          {tab === "timeline" && <Timeline claims={claims} />}
          {tab === "predictions" && <Predictions claims={claims} />}
          {tab === "sources" && <Sources claims={claims} />}
        </div>
        {tab === "overview" && moves.length > 0 && (
          <aside className="lg:sticky lg:top-20 lg:self-start">
            <SubTitle className="mb-2">Market since it began</SubTitle>
            <MoveCharts moves={moves} />
            <p className="mt-1 text-xs text-ink-soft">
              <a href="https://www.coingecko.com/" target="_blank" rel="noreferrer" className="hover:text-ink hover:underline">Powered by CoinGecko</a>
            </p>
          </aside>
        )}
      </div>
    </Page>
  );
}
