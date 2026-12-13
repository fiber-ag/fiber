import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Avatar } from "@/components/Avatar";
import { Box, Empty, Label, Menu, OutLink, Page, PageTabs, SPLIT, SubTitle, withParam } from "@/components/Page";
import { PersonPost } from "@/components/PersonPost";
import { TrackButton } from "@/components/Prefs";
import { StoryRows } from "@/components/StoryRow";
import { TalkCard } from "@/components/TalkCard";
import { listClaims, type ClaimView } from "@/lib/claims";
import { groupMentions } from "@/lib/discovery";
import { ENTITY_TYPE_LABEL, formatClock, withoutSpeaker, withStart } from "@/lib/format";
import { comparisonStories, listTopics } from "@/lib/people";
import { groupTalks, kindLabel, outletsOf, parseDays, talkEvidence, WINDOWS } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";
import { getEntity } from "@/lib/queries";
import { followedStories, listStories } from "@/lib/stories";
import { parseSourceGroup, SOURCE_GROUP_LABEL, SOURCE_GROUPS } from "@/lib/sources";
import { ComparePeople } from "./ComparePeople";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
const one = (sp: Params, k: string) => (Array.isArray(sp[k]) ? sp[k][0] : sp[k]) ?? null;
const link = "text-[14px] font-medium text-accent hover:underline";
const TABS = [
  { id: null, label: "Compare" },
  { id: "latest", label: "Latest" },
  { id: "talks", label: "Talks" },
] as const;

function compareEntry(c: ClaimView) {
  const speaker = c.speakers[0];
  const talk = talkEvidence(c);
  const outlet = outletsOf(c)[0];
  const source = talk
    ? { url: talk.t0 === null ? talk.episode.url : withStart(talk.episode.url, talk.t0), name: talk.t0 === null ? "Watch" : `Watch at ${formatClock(talk.t0)}` }
    : outlet;
  return {
    id: speaker.entity_id!,
    name: speaker.name,
    content: (
      <>
        <Link href={`/people/${encodeURIComponent(speaker.entity_id!)}`} className="group flex items-center gap-2.5 pr-16">
          <Avatar name={speaker.name} image={speaker.image} className="size-8 text-[11px]" />
          <div className="min-w-0">
            <p className="font-medium text-ink group-hover:underline">{speaker.name}</p>
            {speaker.headline && <p className="text-[13px] text-ink-soft" data-speaker-headline>{speaker.headline}</p>}
            <time dateTime={c.first_said_at} className="text-[13px] text-ink-soft">
              {new Date(c.first_said_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}
            </time>
          </div>
        </Link>
        <Link href={`/claims/${c.id}`} className="my-2.5 block text-[15px] leading-relaxed text-ink hover:text-accent">
          {withoutSpeaker(c.statement, speaker.name)}
        </Link>
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px] text-ink-soft">
          {kindLabel(c)}
          {source && <OutLink href={source.url}>{source.name}</OutLink>}
        </div>
      </>
    ),
  };
}

export default async function TopicPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const id = decodeURIComponent((await params).id);
  const entity = await getEntity(id);
  if (!entity) notFound();
  if (entity.type === "person") redirect(`/people/${encodeURIComponent(id)}`);
  const sp = await searchParams;
  const rawTab = one(sp, "tab");
  const tab = rawTab === "latest" || rawTab === "talks" ? rawTab : null;
  const q = one(sp, "q")?.trim().slice(0, 200) || null;
  const source = parseSourceGroup(one(sp, "source"));
  const days = parseDays(one(sp, "days"));
  const base = `/topics/${encodeURIComponent(id)}`;
  const filters = { entity: id, q, source, days: days || null };
  const cursor = one(sp, "after");
  const requested = one(sp, "story");
  const allMentions = tab === "latest" && one(sp, "mentions") === "all";
  const prefs = await readPrefs();
  const [stories, followed, stats, related, choices, latest, talkFeed] = await Promise.all([
    listStories({ list: "following", stories: [], topics: [id], limit: 5, cursor: one(sp, "older") }),
    followedStories(prefs.stories),
    listTopics({ ids: [id], days: days || null, limit: 1 }),
    listTopics({ relatedTo: id, days: days || null, limit: 6 }),
    tab === null ? comparisonStories(id, days) : [],
    tab === "latest" ? listClaims({ ...filters, cursor, limit: 30 }) : null,
    tab === "talks" ? listClaims({ ...filters, cursor, kind: "talk", limit: 100 }) : null,
  ]);
  const story = requested ? choices.find((option) => option.id === requested) : !q && !source ? choices[0] : undefined;
  const compare = tab === null ? await listClaims({ ...filters, story: story?.id, latestByPerson: true, limit: 200, cursor }) : null;
  const here = { tab, q, source, days: days === 30 ? null : String(days), mentions: allMentions ? "all" : null };
  const scoped = { ...here, story: tab === null ? story?.id ?? "all" : null };
  const s = stats[0];
  const window = WINDOWS.find((w) => w.days === days)!.label.toLowerCase();
  const talks = talkFeed ? groupTalks(talkFeed.claims) : [];
  const next = (latest ?? talkFeed ?? compare)?.next_cursor;
  const empty = (
    <Empty>
      No {tab === "talks" ? "recorded talks" : tab === "latest" ? "mentions" : "individual statements"} {q && <>matching “{q}” </>}about {entity.name}
      {story && <> in “{story.title}”</>}{source && <> from {SOURCE_GROUP_LABEL[source]}</>}{days ? ` in the ${window}` : ""}.
      <span className="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-2">
        {q && <Link href={withParam(base, scoped, "q", null)} className={link}>Clear search</Link>}
        {source && <Link href={withParam(base, scoped, "source", null)} className={link}>Clear source</Link>}
        {days !== 0 && <Link href={withParam(base, scoped, "days", "0")} className={link}>Reset dates</Link>}
        {story && <Link href={withParam(base, here, "story", "all")} className={link}>All stories</Link>}
        <Link href={tab === "latest" ? "/topics" : `${base}?tab=latest&days=0`} className={link}>{tab === "latest" ? "Explore stories" : "See all mentions"}</Link>
      </span>
    </Empty>
  );
  return (
    <Page>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Label><Link href="/topics" className="hover:text-ink">Topics</Link>　/　{ENTITY_TYPE_LABEL[entity.type]}</Label>
        {entity.symbol && <Link href={`/companies/${encodeURIComponent(id)}`} className={link}>{entity.name} market →</Link>}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-[28px] leading-tight font-light tracking-[-0.02em] text-ink sm:text-[30px]">{entity.name}</h1>
        <TrackButton id={id} name={entity.name} />
      </div>
      <div className="mt-2 flex flex-wrap justify-between gap-x-3 gap-y-1.5 text-[14px] text-ink-soft">
        <p>
          {s ? <>
            <Link href={`${withParam(base, { days: here.days }, "story", "all")}#voices`} className={link}>{s.people} {s.people === 1 ? "person" : "people"} ↓</Link>
            {" · "}{s.claims} statement{s.claims === 1 ? "" : "s"} · {window}
          </> : `No speakers on record ${days ? "in the " + window : "yet"}`}
        </p>
        <p>Following includes future stories in <Link className={link} href="/topics?list=following">My stories →</Link></p>
      </div>

      <PageTabs label={`${entity.name} views`} tabs={TABS.map((t) => ({ href: withParam(base, { ...here, mentions: null }, "tab", t.id), label: t.label, on: t.id === tab }))} />
      <div className={SPLIT}>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <form action={base} role="search" className="flex min-w-0 flex-1 basis-[260px] items-center rounded-lg border border-line bg-bg px-3 focus-within:border-accent">
              {Object.entries(scoped).map(([name, value]) => name !== "q" && value && <input key={name} type="hidden" name={name} value={value} />)}
              <input key={q} type="search" name="q" defaultValue={q ?? ""} placeholder="Search in this topic" aria-label="Search in this topic" className="h-9 min-w-0 flex-1 text-[16px] outline-none sm:text-[14px]" />
              <button type="submit" className={link}>Search</button>
            </form>
            <div className="ml-auto flex items-center gap-4">
              <Menu label="Sources" items={[null, ...SOURCE_GROUPS].map((g) => ({ href: withParam(base, scoped, "source", g), label: g ? SOURCE_GROUP_LABEL[g] : "All sources", on: g === source }))} />
              <Menu label="Window" items={WINDOWS.map((w) => ({ href: withParam(base, scoped, "days", w.days === 30 ? null : String(w.days)), label: w.label, on: w.days === days }))} />
            </div>
          </div>
          {compare && (
            <>
              <div className="mb-3 rounded-xl border border-line bg-bg px-4 py-3">
                <Label>{story ? "Compare on one story" : "Across this topic"}</Label>
                <SubTitle className="mt-1">{story ? <Link href={`/stories/${story.id}`} className="hover:underline">{story.title} ↗</Link> : "Latest from each person"}</SubTitle>
                {choices.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
                    <details className="group min-w-0 grow">
                      <summary className={`cursor-pointer ${link}`}>{story ? "Change story" : "Compare on one story"}</summary>
                      <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto">
                        {choices.map((option) => (
                          <li key={option.id}>
                            <Link href={withParam(base, here, "story", option.id)} aria-current={option.id === story?.id ? "true" : undefined} className="block py-2 text-[14px] hover:underline aria-current:font-medium">
                              {option.title} · {option.people} people
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </details>
                    {story && <Link href={withParam(base, here, "story", "all")} className={link}>Latest from each person →</Link>}
                  </div>
                )}
              </div>
              <div id="voices" className="scroll-mt-32">
                {compare.claims.length ? <ComparePeople key={JSON.stringify([id, scoped, cursor])} entries={compare.claims.map(compareEntry)} /> : empty}
              </div>
            </>
          )}
          {latest && (
            <>
              <div className="mb-3 flex justify-end">
                <Link href={withParam(base, here, "mentions", allMentions ? null : "all")} className={link}>
                  {allMentions ? "Group related mentions" : "Show all mentions"}
                </Link>
              </div>
              {latest.claims.length ? (
                <div className="divide-y divide-line rounded-xl border border-line bg-bg">
                  {(allMentions ? latest.claims.map((c) => [c]) : groupMentions(latest.claims)).map(([first, ...rest]) => (
                    <div key={first.id}>
                      <PersonPost claim={first} />
                      {rest.length > 0 && <details>
                        <summary className={`cursor-pointer px-5 pb-3 ${link}`}>{rest.length} more from this speaker in the same report</summary>
                        {rest.map((c) => <PersonPost key={c.id} claim={c} />)}
                      </details>}
                    </div>
                  ))}
                </div>
              ) : empty}
            </>
          )}
          {talkFeed && (talks.length ? <div className="space-y-4">{talks.map((t) => <TalkCard key={t.id} talk={t} showSpeaker />)}</div> : empty)}
          {next && <Link href={withParam(base, scoped, "after", next)} className={`mt-5 block ${link}`}>{tab === "latest" ? "Older mentions" : tab === "talks" ? "Earlier moments" : "More people"} →</Link>}
        </div>
        <aside className="min-w-0 space-y-6">
          {stories.stories.length > 0 && (
            <section id="stories" className="scroll-mt-32">
              <SubTitle className="mb-3">Related stories</SubTitle>
              <StoryRows stories={stories.stories.slice(0, 1)} followed={followed} />
              {stories.stories.length > 1 && (
                <details className="mt-2">
                  <summary className={`mb-2 cursor-pointer ${link}`}>See all {stories.stories.length} on this page</summary>
                  <StoryRows stories={stories.stories.slice(1)} followed={followed} />
                </details>
              )}
              {stories.next && <Link href={`${withParam(base, { ...scoped, after: cursor }, "older", stories.next)}#stories`} className={link}>Older stories →</Link>}
            </section>
          )}
          {related.length > 0 && (
            <section>
              <SubTitle className="mb-3">Related topics</SubTitle>
              <Box>
                <ul className="divide-y divide-line">
                  {related.map((r) => (
                    <li key={r.id}>
                      <Link href={`/topics/${encodeURIComponent(r.id)}`} className="flex items-center justify-between gap-3 px-4 py-3 text-[14px] hover:bg-surface">
                        <span className="min-w-0 truncate font-medium">{r.name}</span>
                        <span className="shrink-0 text-[13px] text-ink-soft">{r.people} {r.people === 1 ? "person" : "people"} →</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </Box>
            </section>
          )}
        </aside>
      </div>
    </Page>
  );
}
