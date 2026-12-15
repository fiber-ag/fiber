import Link from "next/link";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { CitePeek } from "@/components/CitePeek";
import { Box, Empty, OutLink, PageTabs, SubTitle } from "@/components/Page";
import { storySpeakers } from "@/lib/voices";
import { StoryPeople } from "./StoryPeople";
import { MoveCharts, plural, StoryTags } from "@/components/StoryRow";
import type { ClaimView } from "@/lib/claims";
import { entityHref, idType, withoutSpeaker } from "@/lib/format";
import { getStory } from "@/lib/stories";
import {
  timelineUpdates, opinionsOf, parseStoryTab, peekOf, sourceGroups, timelineWindow, type TimelineWindow, storyHref, STORY_TABS, timelineOf, type Attributed, type Peek, type StoryTab, type View,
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

function Update({ items, story, timed = false }: { items: Attributed[]; story: string; timed?: boolean }) {
  const { speaker, source, at } = items[0];
  const id = speaker?.entity_id;
  const name = speaker?.name ?? source?.name ?? "Unattributed";
  const author = (
    <>
      <Avatar name={name} image={speaker?.image ?? null} person={!!id && idType(id) === "person"} className="size-9 text-xs" />
      {name}
    </>
  );
  return (
    <article>
      <header className="flex flex-wrap items-center justify-between gap-2">
        {id ? (
          <Link href={entityHref({ id, type: idType(id) })} className="flex items-center gap-2.5 font-semibold hover:underline">{author}</Link>
        ) : <span className="flex items-center gap-2.5 font-semibold">{author}</span>}
        <time dateTime={at} className="text-[13px] text-ink-soft tabular-nums">{timed ? at.slice(11, 16) + " UTC" : day(at)}</time>
      </header>
      <ul className={items.length > 1 ? "mt-3 list-disc space-y-2 pl-5 marker:text-ink-faint" : "mt-3"}>
        {items.map(a => (
          <li key={a.claim} className="leading-relaxed">
            <Link href={`/claims/${a.claim}?story=${story}`} className="hover:text-accent">
              {withoutSpeaker(a.statement, speaker?.name)}
            </Link>
          </li>
        ))}
      </ul>
      <footer className="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-2 text-sm">
        {source && <OutLink href={source.url}>{source.name}</OutLink>}
        {items.some(a => a.quote) && (
          <details className="min-w-0 flex-1 basis-36 text-ink-soft">
            <summary className="cursor-pointer hover:text-accent">{items.length > 1 ? "Source passages" : "Source passage"}</summary>
            {items.map(a => a.quote && (
              <blockquote key={a.claim} className="mt-3 border-l-2 border-line pl-3 leading-relaxed">“{a.quote}”</blockquote>
            ))}
          </details>
        )}
      </footer>
    </article>
  );
}

function Overview({ found, peek }: { found: Found; peek: PeekFor }) {
  const { story, brief, claims } = found;
  const entries = [...(brief?.timeline ?? [])].reverse();
  const questions = brief?.open_questions ?? [];
  const developments = (rows: typeof entries) => (
    <ol className="divide-y divide-line">
      {rows.map((t, i) => (
        <li key={i} className="grid gap-1 py-4 sm:grid-cols-[120px_1fr] sm:gap-4">
          <time dateTime={t.date} className="pt-1 text-sm font-medium text-ink-soft">{day(t.date)}</time>
          <p className="leading-relaxed"><CitePeek story={story.id} peek={peek(t.claims)}>{t.text}</CitePeek></p>
        </li>
      ))}
    </ol>
  );
  return (
    <div className="space-y-7">
      {brief?.headline && (
        <section className="rounded-2xl border border-[#dce1fc] bg-[#f4f6ff] p-5 sm:p-6">
          <h2 className="text-sm font-semibold text-accent">In brief</h2>
          <p className="mt-2 text-lg leading-relaxed tracking-tight sm:text-xl">{brief.headline}</p>
        </section>
      )}
      <section id="developments" className="scroll-mt-32 rounded-2xl border border-line bg-white px-5 py-5 sm:px-6">
        <h2 className="text-xl font-semibold tracking-tight">{entries.length ? "Key developments" : "Latest reports"}</h2>
        {entries.length ? (
          <>
            {developments(entries.slice(0, 3))}
            {entries.length > 3 && (
              <details className="border-t border-line py-4">
                <summary className="cursor-pointer text-sm font-medium text-ink-soft hover:text-accent">{plural(entries.length - 3, "earlier development")}</summary>
                {developments(entries.slice(3))}
              </details>
            )}
          </>
        ) : (
          <div className="my-4 space-y-6">
            {timelineUpdates(timelineOf(claims, true).flatMap(d => d.said).slice(0, 3)).map(items =>
              <Update key={items[0].claim} items={items} story={story.id} />)}
            {!claims.length && <Empty>No reports available yet.</Empty>}
          </div>
        )}
        <Link className="block border-t border-line pt-4 text-sm font-medium text-accent hover:underline" href={storyHref(story.id, "timeline")}>View full timeline →</Link>
      </section>
      {questions.length > 0 && (
        <section>
          <h2 className="mb-3 text-xl font-semibold tracking-tight">Open questions</h2>
          <ol className="divide-y divide-line rounded-2xl border border-line bg-white px-5 sm:px-6">
            {questions.map((q, i) => (
              <li key={i} className="flex gap-3 py-4 leading-relaxed">
                <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-accent-chip text-sm font-semibold text-accent">{i + 1}</span>
                <p><CitePeek story={story.id} peek={peek(q.claims)}>{q.text}</CitePeek></p>
              </li>
            ))}
          </ol>
        </section>
      )}
      {story.tags.length > 0 && <StoryTags tags={story.tags} />}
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
            {v.said.map(a => <li key={a.claim}><Update story={story} items={[a]} /></li>)}
          </ul>
        </details>
      )}
    </li>
  );
}

function Perspectives({ found, peek }: { found: Found; peek: PeekFor }) {
  const { story, brief, claims } = found;
  const { groups } = opinionsOf(brief, claims);
  return (
    <div className="max-w-[860px]">
      {groups.map(({ issue, views }) => (
        <Section key={issue} title={issue}>
          <ul className="divide-y divide-line">{views.map((v, i) => <ViewItem story={story.id} key={i} v={v} peek={peek} />)}</ul>
        </Section>
      ))}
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
      <nav className="mb-6 flex flex-wrap items-center justify-between gap-3 text-sm" aria-label="Timeline order">
        <div className="inline-flex rounded-xl border border-line bg-white p-1 font-medium text-ink-soft">
          {[true, false].map(desc => (
            <Link key={String(desc)} href={desc ? url : url + "&order=oldest"} aria-current={latest === desc ? "page" : undefined}
              className="rounded-lg px-3 py-2 hover:text-accent aria-[current=page]:bg-accent-chip aria-[current=page]:text-accent">
              {desc ? "Latest first" : "Oldest first"}
            </Link>
          ))}
        </div>
        {!latest && current && <a className="font-medium text-accent hover:underline" href="#latest">Jump to latest ↓</a>}
      </nav>
      {!current && <Empty>No statements in this period.</Empty>}
      <ol className="space-y-7">
        {days.map(d => (
          <li key={d.day}>
            <h2 className="mb-4 flex flex-wrap items-baseline gap-x-3 text-lg font-semibold tracking-tight">
              <time dateTime={d.day}>{day(d.day)}</time>
              <span className="text-sm font-normal tracking-normal text-ink-soft">{plural(d.said.length, "statement")}</span>
            </h2>
            <ol className="ml-1.5 space-y-4 border-l-2 border-[#d9dce6] pl-5 sm:pl-7">
              {timelineUpdates(d.said).map(items => {
                const newest = items.some(a => a.claim === current?.claim);
                return (
                  <li key={items[0].claim} id={newest ? "latest" : undefined}
                    className={`relative scroll-mt-32 rounded-2xl border bg-white p-4 sm:p-5 ${newest ? "border-[#bbc4ff]" : "border-line"}`}>
                    <span aria-hidden className={`absolute top-7 -left-[28px] size-3 rounded-full ring-4 ring-[#f3f4f1] sm:-left-[36px] ${newest ? "bg-accent" : "bg-[#afb5c6]"}`} />
                    {newest && <p className="mb-3 text-xs font-semibold text-accent">Latest update</p>}
                    <Update items={items} story={story} timed />
                  </li>
                );
              })}
            </ol>
          </li>
        ))}
      </ol>
    </div>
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

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const found = await getStory((await params).id).catch(() => null);
  if (!found) return { title: "Story · Fiber" };
  const { story, brief, claims } = found;
  const headline = story.question || story.title;
  const title = `${headline} · Fiber`;
  const summary = brief?.headline || `${claims.length} verified claims tracked with CoinGecko market moves on Fiber.`;
  const description = summary.slice(0, 220);
  return {
    title,
    description,
    openGraph: { title, description, type: "article" },
    twitter: { card: "summary", title, description },
  };
}

export default async function StoryPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const { id } = await params;
  const { tab: raw, order, from, to } = await searchParams;
  const tab = parseStoryTab(Array.isArray(raw) ? raw[0] : raw);
  const window = tab === "timeline" ? timelineWindow(from, to) : null;
  const found = await getStory(id);
  if (!found) notFound();
  const { story, brief, claims, cited, moves } = found;
  const href = (t: StoryTab) => storyHref(story.id, t);
  if (story.id !== id) {
    const sorted = order === "oldest" && (tab === "sources" || tab === "timeline");
    redirect(href(tab) + (sorted ? "&order=oldest" : "") + (window ? "&" + new URLSearchParams(window) : ""));
  }
  const speakers = storySpeakers(claims);
  const active = tab === "opinions" && !speakers.length ? "overview" : tab;
  const tabs = STORY_TABS.filter(t => t.id !== "opinions" || speakers.length > 0);
  const byId = new Map([...claims, ...cited].map(c => [c.id, c]));
  const peek: PeekFor = ids => peekOf(ids, byId, found.articles);
  return (
    <div className="mx-auto min-h-screen max-w-[900px] px-5 py-7 text-ink sm:px-10 sm:py-10 [--ink:#171923] [--ink-soft:#606779] [--line:#e6e8ef] [--accent:#4054db] [--accent-chip:#eef1ff]">
      <Link href="/topics" className="text-sm font-medium text-accent hover:underline">← Topics</Link>
      <h1 className="mt-5 text-[27px] leading-[1.16] font-semibold tracking-tight text-balance sm:text-[36px]">{story.question || story.title}</h1>
      <div className="mt-5 mb-7 [&_nav]:gap-x-3 sm:[&_nav]:gap-x-5 [&_nav_a]:font-medium [&_nav_a[aria-current=page]]:border-accent [&_nav_a[aria-current=page]]:text-accent">
        <PageTabs label="Story sections" tabs={tabs.map(t => ({
          href: href(t.id),
          label: t.id === "opinions" ? `People (${speakers.length})` : t.label,
          on: t.id === active,
        }))} />
      </div>
      <div className="space-y-8 [overflow-wrap:anywhere]">
        <div className="space-y-8">
          {active === "overview" && <Overview found={found} peek={peek} />}
          {active === "overview" && !!brief?.views.length && (
            <details className="rounded-2xl border border-line bg-white p-5">
              <summary className="cursor-pointer font-semibold">Perspectives by issue</summary>
              <div className="mt-5"><Perspectives found={found} peek={peek} /></div>
            </details>
          )}
          {active === "opinions" && <StoryPeople groups={speakers} story={id} />}
          {tab === "timeline" && <Timeline story={id} claims={claims} window={window} latest={order !== "oldest"} />}
          {tab === "sources" && <Sources found={found} chronological={order === "oldest"} />}
        </div>
        {active === "overview" && moves.length > 0 && (
          <details className="rounded-2xl border border-line bg-white p-5">
            <summary className="cursor-pointer font-semibold">Market moves since the story began</summary>
            <div className="mt-4 max-w-sm">
              <MoveCharts moves={moves} />
              <a href="https://www.coingecko.com/" target="_blank" rel="noreferrer" className="mt-1 block text-xs text-ink-soft hover:underline">Powered by CoinGecko</a>
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
