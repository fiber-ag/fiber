import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { CitePeek } from "@/components/CitePeek";
import { Box, Empty, Label, OutLink, Page, PageTabs, SubTitle } from "@/components/Page";
import { StoryFollowButton } from "@/components/Prefs";
import { followIds, MoveCharts, plural, StoryTags } from "@/components/StoryRow";
import type { ClaimView } from "@/lib/claims";
import { entityHref, idType, withoutSpeaker } from "@/lib/format";
import { readPrefs } from "@/lib/prefs-server";
import { followedStories, getStory } from "@/lib/stories";
import {
  attribute, forecastLabel, opinionsOf, parseStoryTab, peekOf, predictionsOf, sourceGroups, timelineWindow, type TimelineWindow, storyHref, STORY_TABS, timelineOf, type Attributed, type Peek, type StoryTab, type View,
} from "@/lib/story-tabs";
export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
type Found = NonNullable<Awaited<ReturnType<typeof getStory>>>;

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
function Said({ a, story, time = false }: { a: Attributed; story: string; time?: boolean }) {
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
        <Link href={`/claims/${a.claim}?story=${story}`} className="mt-0.5 block text-[15px] leading-relaxed text-ink hover:underline">
          {withoutSpeaker(a.statement, who?.name)}
        </Link>
        {a.quote && <details className="mt-1">
          <summary className="cursor-pointer text-[13px] text-accent">Read original passage</summary>
          <blockquote className="mt-2 border-l border-ink-faint/60 pl-3 text-[14px] leading-relaxed text-ink-soft">
          {a.source && a.source.kind !== "stream" && <span className="block text-[12px] text-ink-faint">From {a.source.name}</span>}
          “{a.quote}”
        </blockquote></details>}
        {a.source && (
          <OutLink href={a.source.url} className="mt-1.5 text-[13px]">
            {a.source.name}{a.source.kind === "stream" ? ` · ${when(a.source.at)}` : ""}
          </OutLink>
        )}
      </div>
    </div>
  );
}

const SaidList = ({ items, time, story, latest }: { items: Attributed[]; time?: boolean; story: string; latest?: string }) => (
  <Box>
    <ul className="divide-y divide-line">
      {items.map((a) => (
        <li key={a.claim} id={a.claim === latest ? "latest" : undefined} className="scroll-mt-40 px-4 py-4 sm:px-5">
          {a.claim === latest && <Label className="mb-2 text-accent">Latest update</Label>}
          <Said a={a} time={time} story={story} />
        </li>
      ))}
    </ul>
  </Box>
);

function Overview({ found, peek }: { found: Found; peek: PeekFor }) {
  const { story, brief, claims } = found;
  const entries = brief?.timeline ?? [];
  const questions = brief?.open_questions ?? [];
  const latest = timelineOf(claims, true).flatMap(d => d.said).slice(0, 3);
  return (
    <div className="max-w-[860px]">
      {questions.length > 0 && (
        <Section title="Still open">
          <a href="#developments" className="sr-only focus:not-sr-only focus:text-accent">Skip to what changed</a>
          <ul className="space-y-2 text-[15px] leading-relaxed">
            {questions.map((q, i) => <li key={i}><CitePeek story={story.id} peek={peek(q.claims)}>{q.text}</CitePeek></li>)}
          </ul>
        </Section>
      )}
      <div id="developments" tabIndex={-1} className="mt-6 scroll-mt-32 first:mt-0">
        <Section title={entries.length ? "What changed" : "What was reported"}>
          {entries.length ? (
            <ol className="space-y-4">
              {[...entries].reverse().map((t, i) => (
                <li key={i}>
                  <time className="mb-1 block text-[13px] text-ink-soft tabular-nums">{t.date}</time>
                  <p className="text-[15px] leading-relaxed"><CitePeek story={story.id} peek={peek(t.claims)}>{t.text}</CitePeek></p>
                </li>
              ))}
            </ol>
          ) : (
            <>
              <p className="mb-3 text-sm text-ink-soft">No summary yet. {plural(story.sources, "source")} on file. Several outlets can cover the same announcement.</p>
              <SaidList items={latest} story={story.id} />
            </>
          )}
        </Section>
      </div>
      <Link className="mt-4 inline-block text-sm text-accent hover:underline" href={storyHref(story.id, "timeline")}>All {plural(story.claims, "statement")} →</Link>
      {story.tags.length > 0 && <div className="mt-6"><StoryTags tags={story.tags} /></div>}
    </div>
  );
}

function ViewItem({ v, peek, story }: { v: View; peek: PeekFor; story: string }) {
  return (
    <li className="py-4 first:pt-0">
      <p className="text-[15.5px] leading-relaxed">
        <CitePeek story={story} peek={peek(v.cites)}><WithPoint text={v.text} point={v.point} mark="bg-accent-chip" /></CitePeek>
      </p>
      {v.said.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-[13px] text-accent">Supporting statements ({v.said.length})</summary>
          <ul className="mt-3 space-y-4 border-l border-line pl-4">
            {v.said.map(a => <li key={a.claim}><Said story={story} a={a} /></li>)}
          </ul>
        </details>
      )}
    </li>
  );
}

function Opinions({ found, peek }: { found: Found; peek: PeekFor }) {
  const { story, brief, claims } = found;
  const { groups, others, reports } = opinionsOf(brief, claims);
  return (
    <div className="max-w-[860px]">
      {!groups.length && !others.length && <Empty>No named opinion yet.</Empty>}
      {groups.map(({ issue, views }) => (
        <Section key={issue} title={issue}>
          <ul className="divide-y divide-line">{views.map((v, i) => <ViewItem story={story.id} key={i} v={v} peek={peek} />)}</ul>
        </Section>
      ))}
      {others.length > 0 && (
        <Section title={groups.length ? "More opinions" : "What people think"}>
          <SaidList story={story.id} items={others} />
        </Section>
      )}
      {reports.length > 0 && <Section title="What was reported"><SaidList story={story.id} items={reports} /></Section>}
    </div>
  );
}

function Timeline({ claims, story, window, latest }: { claims: ClaimView[]; story: string; window: TimelineWindow | null; latest: boolean }) {
  const days = timelineOf(claims, latest, window);
  const current = latest ? days[0]?.said[0] : days.at(-1)?.said.at(-1);
  const base = storyHref(story, "timeline");
  const url = window ? base + "&" + new URLSearchParams(window) : base;
  return (
    <div className="max-w-[860px]">
      {window && <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md bg-accent-chip px-3 py-2 text-sm">
        <span>{when(window.from)} – {when(window.to)}</span>
        <Link href={base} className="font-medium text-accent hover:underline">Clear dates ×</Link>
      </div>}
      <nav className="mb-4 flex flex-wrap gap-3 text-sm text-accent" aria-label="Timeline order">
        <Link href={url} aria-current={latest ? "page" : undefined} className="aria-current:font-semibold hover:underline">Latest first</Link>
        <Link href={url + "&order=oldest"} aria-current={!latest ? "page" : undefined} className="aria-current:font-semibold hover:underline">From the start</Link>
        {current && <a className="ml-auto hover:underline" href="#latest">Jump to latest</a>}
      </nav>
      {!current && <Empty>No statements in this period.</Empty>}
      <ol className="space-y-5">
        {days.map(d => (
          <li key={d.day}>
            <Label className="sticky top-[104px] z-10 bg-surface py-2 lg:top-14">{day(d.day + "T00:00:00Z")} · {plural(d.said.length, "statement")}</Label>
            <SaidList story={story} items={d.said} time latest={current?.claim} />
          </li>
        ))}
      </ol>
    </div>
  );
}

function Predictions({ claims, story }: { claims: ClaimView[]; story: string }) {
  const list = predictionsOf(claims);
  if (!list.length) return <Empty>No one has made a forecast in this story yet.</Empty>;
  return (
    <Box className="max-w-[860px] divide-y divide-line">
      {list.map(c => {
        const rule = (c.prediction as { resolves_if?: string } | null)?.resolves_if;
        return (
          <article key={c.id} className="space-y-3 p-4 sm:p-5">
            <div className="flex flex-wrap justify-between gap-2 text-sm">
              <strong className="font-medium text-accent">{forecastLabel(c)}</strong>
              <span className="text-ink-soft">{c.target_time ? "Due " + c.target_time : "No deadline set"}</span>
            </div>
            <Said a={attribute(c)} story={story} />
            {c.condition && <p className="text-sm text-ink-soft"><b>Condition</b> · {c.condition}</p>}
            {rule && <p className="text-sm text-ink-soft"><b>What would settle it</b> · {rule}</p>}
            {c.verdict_reason && <p className="text-sm">{c.verdict_reason}</p>}
          </article>
        );
      })}
    </Box>
  );
}

function Sources({ found, chronological }: { found: Found; chronological: boolean }) {
  const { story, brief, claims } = found;
  const groups = sourceGroups(brief, claims, chronological);
  if (!groups.length) return <Empty>No source on record for this story.</Empty>;
  const href = storyHref(story.id, "sources");
  const statements = new Map(claims.map(c => [c.id, c.statement]));
  return (
    <div className="max-w-[900px]">
      <Link className="text-sm text-accent hover:underline" href={chronological ? href : href + "&order=oldest"}>{chronological ? "Group by question or event" : "Show in chronological order"} →</Link>
      {groups.map(([issue, list]) => (
        <Section key={issue} title={issue}>
          <Box>
            <ul className="divide-y divide-line">
              {list.map(s => (
                <li key={s.url} className="space-y-1.5 px-4 py-3">
                  <p className="text-[13px] text-ink-soft">{s.relayed ? "Repeats earlier coverage" : s.firsthand ? "First-hand source" : "Reporting"} · {s.name} · {when(s.at)}</p>
                  <OutLink href={s.url} className="max-w-full [overflow-wrap:anywhere]">{s.title || s.name}</OutLink>
                  <details className="text-[13px]">
                    <summary className="cursor-pointer text-accent">Referenced by {plural(s.claims.length, "statement")}</summary>
                    {s.claims.map(id => <Link key={id} className="mt-2 block hover:underline" href={`/claims/${id}?story=${story.id}`}>{statements.get(id)}</Link>)}
                  </details>
                </li>
              ))}
            </ul>
          </Box>
        </Section>
      ))}
    </div>
  );
}

export default async function StoryPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const { id } = await params;
  const { tab: raw, order, from, to } = await searchParams;
  const tab = parseStoryTab(Array.isArray(raw) ? raw[0] : raw);
  const window = tab === "timeline" ? timelineWindow(from, to) : null;
  const [found, prefs] = await Promise.all([getStory(id), readPrefs()]);
  if (!found) notFound();
  const { story, brief, claims, cited, moves } = found;
  const href = (t: StoryTab) => storyHref(story.id, t);
  if (story.id !== id) {
    const sorted = order === "oldest" && (tab === "sources" || tab === "timeline");
    redirect(href(tab) + (sorted ? "&order=oldest" : "") + (window ? "&" + new URLSearchParams(window) : ""));
  }
  const also = followIds(await followedStories(prefs.stories)).get(story.id) ?? [];
  const byId = new Map([...claims, ...cited].map(c => [c.id, c]));
  const peek: PeekFor = ids => peekOf(ids, byId, found.articles);
  return (
    <Page>
      <div className="flex items-center justify-between gap-3">
        <Link href="/topics" className="text-sm text-accent hover:underline">← Topics</Link>
        <StoryFollowButton id={story.id} title={story.title} also={also} />
      </div>
      <div className="max-w-[940px]">
        <h1 className="mt-2 text-[25px] leading-tight font-light tracking-tight sm:text-[30px]">{story.question || story.title}</h1>
        {brief?.headline && <p className="mt-2 text-base leading-relaxed text-ink-soft">{brief.headline}</p>}
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm font-medium text-accent">
          <Link href={href("sources")} className="hover:underline">{plural(story.sources, "source")} →</Link>
          {story.people > 0 && <Link href={href("opinions")} className="hover:underline">{story.people} {story.people === 1 ? "person" : "people"} →</Link>}
          <Link href={href("timeline")} className="hover:underline">{plural(story.claims, "statement")} →</Link>
        </div>
      </div>
      <div className="[&_nav]:flex-wrap [&_nav]:gap-y-0">
        <PageTabs label="Story sections" tabs={STORY_TABS.map(t => ({ href: href(t.id), label: t.label, on: t.id === tab }))} />
      </div>
      <div className={tab === "overview" && moves.length ? "grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,1fr)_288px]" : ""}>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          {tab === "overview" && <Overview found={found} peek={peek} />}
          {tab === "opinions" && <Opinions found={found} peek={peek} />}
          {tab === "timeline" && <Timeline story={id} claims={claims} window={window} latest={order !== "oldest"} />}
          {tab === "predictions" && <Predictions story={id} claims={claims} />}
          {tab === "sources" && <Sources found={found} chronological={order === "oldest"} />}
        </div>
        {tab === "overview" && moves.length > 0 && (
          <aside className="lg:sticky lg:top-20 lg:self-start">
            <SubTitle className="mb-2">Market since it began</SubTitle>
            <MoveCharts moves={moves} />
            <a href="https://www.coingecko.com/" target="_blank" rel="noreferrer" className="mt-1 block text-xs text-ink-soft hover:underline">Powered by CoinGecko</a>
          </aside>
        )}
      </div>
    </Page>
  );
}
