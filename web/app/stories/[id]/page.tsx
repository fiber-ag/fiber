import Link from "next/link";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { CitePeek } from "@/components/CitePeek";
import { CoinGeckoCredit } from "@/components/CoinGeckoCredit";
import { Empty, OutLink } from "@/components/Page";
import { Speaker } from "@/components/VoicePost";
import { storySpeakers, type VoicePost } from "@/lib/voices";
import type { Brief } from "../../../../src/brief-types.ts";
import { Contents } from "./Contents";
import { StoryPeople } from "./StoryPeople";
import { MoveCharts, plural, StoryTags } from "@/components/StoryRow";
import type { ClaimView } from "@/lib/claims";
import { entityHref, idType, withoutSpeaker } from "@/lib/format";
import { getStory } from "@/lib/stories";
import {
  timelineUpdates, parseStoryTab, peekOf, timelineWindow, type TimelineWindow, storyHref, timelineOf, type Attributed, type Peek,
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

const CARD = "rounded-2xl border border-line bg-white px-5 py-5 sm:px-6";
const H2 = "text-xl font-semibold tracking-tight";

type Stance = Brief["views"][number]["stance"];
const STANCE: Record<Stance, { label: string; panel: string; text: string; bar: string }> = {
  bullish: { label: "Bullish", panel: "border-[#cce6dc] bg-[#f1faf6]", text: "text-emerald-800", bar: "bg-emerald-600" },
  neutral: { label: "Neutral", panel: "border-line bg-surface", text: "text-ink-soft", bar: "bg-[#b9bdc9]" },
  bearish: { label: "Bearish", panel: "border-[#f1d6d1] bg-[#fff6f4]", text: "text-red-800", bar: "bg-red-500" },
};
const STANCES = ["bullish", "neutral", "bearish"] as const;

/** A person's direct quote under the development that cites it. */
function Said({ post, story }: { post: VoicePost; story: string }) {
  return (
    <div className="mt-3 rounded-xl border border-line bg-surface p-4">
      <Speaker post={post} compact />
      <Link href={`/claims/${post.claim.id}?story=${story}`} className="mt-3 block hover:text-accent">
        <blockquote className="font-[Georgia,serif] text-[17px] leading-[1.45]">“{post.quote}”</blockquote>
      </Link>
    </div>
  );
}

/** The brief's dated developments on a rail, newest first, each with up to two of the people it cites. */
function Happened({ found, peek, posts }: { found: Found; peek: PeekFor; posts: Map<string, VoicePost> }) {
  const { story, brief, claims } = found;
  const entries = [...(brief?.timeline ?? [])].reverse();
  const rail = (rows: typeof entries) => (
    <ol>
      {rows.map((t, i) => {
        // Only direct quotes, one a person: a summary would repeat the line above it.
        const said = [...new Map(t.claims.flatMap(id => posts.get(id) ?? []).filter(p => p.quote).map(p => [p.person.id, p])).values()].slice(0, 2);
        return (
          <li key={i} className="relative pb-6 pl-6 before:absolute before:top-2 before:bottom-0 before:left-[4px] before:w-px before:bg-line sm:pl-[104px] sm:before:left-[84px]">
            <span aria-hidden className="absolute top-[7px] left-0 size-[9px] rounded-full border-2 border-accent bg-white sm:left-[80px]" />
            <time dateTime={t.date} className="block text-[13px] font-medium text-ink-soft sm:absolute sm:top-0.5 sm:left-0 sm:w-[68px] sm:text-right">
              {new Date(t.date).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}
            </time>
            <p className="leading-relaxed font-medium"><CitePeek story={story.id} peek={peek(t.claims)}>{t.text}</CitePeek></p>
            {said.map(post => <Said key={post.claim.id} post={post} story={story.id} />)}
          </li>
        );
      })}
    </ol>
  );
  return (
    <div className={CARD}>
      <h2 className={`${H2} mb-5`}>{entries.length ? "What happened" : "Latest reports"}</h2>
      {entries.length ? (
        <>
          {rail(entries.slice(0, 5))}
          {entries.length > 5 && (
            <details className="border-t border-line py-4">
              <summary className="cursor-pointer text-sm font-medium text-ink-soft hover:text-accent">{plural(entries.length - 5, "earlier development")}</summary>
              <div className="mt-5">{rail(entries.slice(5))}</div>
            </details>
          )}
        </>
      ) : (
        <div className="mb-5 space-y-6">
          {timelineUpdates(timelineOf(claims, true).flatMap(d => d.said).slice(0, 3)).map(items =>
            <Update key={items[0].claim} items={items} story={story.id} />)}
        </div>
      )}
      <Link className="block border-t border-line pt-4 text-sm font-medium text-accent hover:underline" href={storyHref(story.id, "timeline")}>View every statement by date →</Link>
    </div>
  );
}

/** The brief's positions by stance, each with the people whose claims it cites; the split bar needs people on both sides. */
function Stand({ found, peek, posts, speakers }: { found: Found; peek: PeekFor; posts: Map<string, VoicePost>; speakers: VoicePost[][] }) {
  const views = (found.brief?.views ?? []).map(v => {
    const people = new Map(v.claims.flatMap(id => posts.get(id) ?? []).map(p => [p.person.id, p.person]));
    return { ...v, people: [...people.values()] };
  }).sort((a, b) => STANCES.indexOf(a.stance) - STANCES.indexOf(b.stance));
  // Each person counts once, by the stance of their newest claim in the story that takes one.
  const latest = speakers.flatMap(posts => [...posts].sort((x, y) => Date.parse(y.at) - Date.parse(x.at)).find(p => p.claim.stance)?.claim.stance?.value ?? []);
  const count = (s: Stance) => latest.filter(v => v === s).length;
  const sides = STANCES.map(s => ({ s, n: count(s) })).filter(x => x.n > 0);
  return (
    <div className={CARD}>
      <h2 className={H2}>Where people stand</h2>
      {count("bullish") > 0 && count("bearish") > 0 && (
        <div role="img" aria-label={sides.map(x => `${x.n} ${x.s}`).join(", ")} className="mt-4 flex gap-[3px]">
          {sides.map(({ s, n }) => (
            <span key={s} style={{ flexGrow: n }} className="min-w-20 basis-0 last:text-right">
              <span className={`font-mono text-[11px] font-semibold tracking-wider uppercase ${STANCE[s].text}`}>{n} {STANCE[s].label}</span>
              <span className={`mt-1 block h-1.5 rounded-full ${STANCE[s].bar}`} />
            </span>
          ))}
        </div>
      )}
      {count("bullish") > 0 && count("bearish") > 0 && latest.length < speakers.length && (
        <p className="mt-2 text-xs text-ink-faint">{latest.length} of {speakers.length} people stated a stance.</p>
      )}
      <ul className="mt-4 grid gap-3 md:grid-cols-2">
        {views.map((v, i) => (
          <li key={i} className={`flex flex-col rounded-xl border p-4 ${STANCE[v.stance].panel}`}>
            <span className={`font-mono text-[11px] font-semibold tracking-wider uppercase ${STANCE[v.stance].text}`}>
              {STANCE[v.stance].label}
            </span>
            <p className="mt-2 leading-relaxed">
              <CitePeek story={found.story.id} peek={peek(v.claims)}><WithPoint text={v.text} point={v.point} mark="bg-accent-chip" /></CitePeek>
            </p>
            {v.people.length > 0 && (
              <span className="mt-auto flex items-center gap-2 pt-3 text-[13px] text-ink-soft">
                <span className="flex -space-x-1.5">
                  {v.people.slice(0, 4).map(p => (
                    <Link key={p.id} href={`/people/${encodeURIComponent(p.id)}`} title={p.name}>
                      <Avatar name={p.name} image={p.image} className="size-7 text-[10px] ring-2 ring-white" />
                    </Link>
                  ))}
                </span>
                {v.people.length > 4 && `+${v.people.length - 4} more`}
              </span>
            )}
          </li>
        ))}
      </ul>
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
  if (story.id !== id) {
    const sorted = order === "oldest" && tab === "timeline";
    redirect(storyHref(story.id, tab) + (sorted ? "&order=oldest" : "") + (window ? "&" + new URLSearchParams(window) : ""));
  }
  const title = <h1 className="mt-4 max-w-[850px] text-[25px] leading-[1.2] font-semibold tracking-tight text-balance sm:text-[32px]">{story.question || story.title}</h1>;
  if (tab === "timeline") {
    return (
      <div className="mx-auto min-h-screen max-w-[900px] px-5 py-7 text-ink wrap-anywhere sm:px-10 sm:py-9">
        <Link href={storyHref(story.id)} className="text-sm font-medium text-accent hover:underline">← Back to the story</Link>
        {title}
        <div className="mt-6"><Timeline story={id} claims={claims} window={window} latest={order !== "oldest"} /></div>
      </div>
    );
  }

  const speakers = storySpeakers(claims);
  const posts = new Map(speakers.flat().map(post => [post.claim.id, post]));
  const byId = new Map([...claims, ...cited].map(c => [c.id, c]));
  const peek: PeekFor = ids => peekOf(ids, byId, found.articles);
  const questions = brief?.open_questions ?? [];
  // A section exists only when the story has something to put in it; the contents list is built from the ones that do.
  const sections = [
    brief?.headline && { id: "brief", label: "In brief", node: (
      <div className="rounded-2xl border border-[#dce1fc] bg-[#f4f6ff] p-5 sm:p-6">
        <h2 className="text-sm font-semibold text-accent">In brief</h2>
        <p className="mt-2 text-lg leading-relaxed tracking-tight sm:text-xl">{brief.headline}</p>
      </div>
    ) },
    (brief?.timeline.length || (!speakers.length && claims.length > 0)) && { id: "happened", label: "What happened", node: <Happened found={found} peek={peek} posts={posts} /> },
    brief?.views.length && { id: "stand", label: "Where people stand", node: <Stand found={found} peek={peek} posts={posts} speakers={speakers} /> },
    moves.length > 0 && { id: "market-moves", label: "Market moves", node: (
      <div className={CARD}>
        <h2 className={H2}>Market moves</h2>
        <p className="mt-1 mb-4 text-xs text-ink-soft">Since the story began · USD</p>
        <div className="max-w-[520px]"><MoveCharts moves={moves} /></div>
        <CoinGeckoCredit />
      </div>
    ) },
    questions.length > 0 && { id: "open", label: "Still open", node: (
      <div className={CARD}>
        <h2 className={H2}>Still open</h2>
        <ol className="mt-1 divide-y divide-line">
          {questions.map((q, i) => (
            <li key={i} className="flex gap-3 py-4 leading-relaxed last:pb-0">
              <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-accent-chip text-sm font-semibold text-accent">{i + 1}</span>
              <p><CitePeek story={story.id} peek={peek(q.claims)}>{q.text}</CitePeek></p>
            </li>
          ))}
        </ol>
      </div>
    ) },
    speakers.length > 0 && { id: "people", label: `People (${speakers.length})`, node: (
      <>
        <h2 className={`${H2} mb-3`}>What {plural(speakers.length, "person").replace("persons", "people")} said</h2>
        <StoryPeople groups={speakers} story={id} />
      </>
    ) },
  ].filter(s => !!s);
  const contents = sections.length >= 3;
  return (
    <div className={`mx-auto min-h-screen px-5 py-7 text-ink sm:px-10 sm:py-9 ${contents ? "max-w-[1180px]" : "max-w-[900px]"}`}>
      <Link href="/topics" className="text-sm font-medium text-accent hover:underline">← Stories</Link>
      {title}
      <div className={`mt-7 grid items-start gap-6 wrap-anywhere ${contents ? "lg:grid-cols-[180px_minmax(0,1fr)] lg:gap-10" : ""}`}>
        {contents && <Contents items={sections.map(({ id, label }) => ({ id, label }))} />}
        <div className="min-w-0 space-y-6">
          {sections.map(s => <section key={s.id} id={s.id} className="scroll-mt-28">{s.node}</section>)}
          {!sections.length && <Empty>No reports available yet.</Empty>}
          {story.tags.length > 0 && <StoryTags tags={story.tags} />}
        </div>
      </div>
    </div>
  );
}
