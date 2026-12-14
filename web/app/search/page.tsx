import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { Box, Empty, Label, Page, PageTitle, withParam } from "@/components/Page";
import { PersonPost } from "@/components/PersonPost";
import { FollowButton, TrackButton } from "@/components/Prefs";
import { StoryRows } from "@/components/StoryRow";
import { listClaims, listVoices, type Voice } from "@/lib/claims";
import { RESULTS, resultType, suggestName } from "@/lib/discovery";
import { parseFilter } from "@/lib/filters";
import { listTopics, type Topic } from "@/lib/people";
import { readPrefs } from "@/lib/prefs-server";
import { SOURCE_GROUP_LABEL } from "@/lib/sources";
import { followedStories, listStories } from "@/lib/stories";

export const dynamic = "force-dynamic";

const link = "text-[14px] font-medium text-accent hover:underline";
const countPeople = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const search = (q: string) => `/search?${new URLSearchParams({ q })}`;

function PersonResult({ person, exact = false }: { person: Voice; exact?: boolean }) {
  const role = person.roles[0];
  return (
    <div className="flex items-center gap-3">
      <Link href={`/people/${encodeURIComponent(person.id)}`} className="group flex min-w-0 flex-1 items-center gap-3">
        <Avatar name={person.name} image={person.image} className="size-8 text-[11px]" />
        <div className="min-w-0">
          <p className="font-medium text-ink group-hover:underline">{person.name}</p>
          <p className="line-clamp-2 text-[13px] text-ink-soft">
            {person.headline || (role && [role.title, role.org].filter(Boolean).join(" · ")) || (person.said ? `${person.said} statement${person.said === 1 ? "" : "s"}` : "Mentioned by others")}
          </p>
          {exact && <span className={link}>Open profile →</span>}
        </div>
      </Link>
      <FollowButton id={person.id} name={person.name} size="sm" />
    </div>
  );
}

function TopicResult({ topic, exact = false }: { topic: Topic; exact?: boolean }) {
  const href = `/topics/${encodeURIComponent(topic.id)}?days=0`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Link className="group min-w-0 flex-1" href={href}>
        <p className="font-medium text-ink group-hover:underline">{topic.name}</p>
        <p className="text-[13px] text-ink-soft">
          {countPeople(topic.people)} · {topic.claims} statement{topic.claims === 1 ? "" : "s"}
        </p>
      </Link>
      {exact ? (
        <Link href={`${href}&story=all`} className="rounded-lg bg-accent px-3 py-2 text-[14px] font-medium text-white hover:bg-ink">
          {topic.people > 1 ? `Compare ${countPeople(topic.people)}` : "View topic"} →
        </Link>
      ) : <TrackButton id={topic.id} name={topic.name} compact />}
    </div>
  );
}

async function SearchIdeas({ q, voices }: { q: string | null; voices: Voice[] }) {
  const topics = await listTopics({ limit: q ? 200 : 1 });
  const suggestion = q && suggestName(q, [...voices, ...topics].map((x) => x.name));
  const speaker = voices.find((v) => v.said > 0);
  return (
    <div className="mt-5 max-w-3xl space-y-4">
      <Box className="space-y-3 p-5">
        {q ? (
          <>
            <p>No results for “{q}”.</p>
            {suggestion && <p>Did you mean <Link href={search(suggestion)} className={link}>{suggestion}</Link>?</p>}
            <Link className={link} href="/search">Clear search</Link>
          </>
        ) : <p>Search for a person, a topic or words you remember. Use ⌘ K or Ctrl K to focus search.</p>}
      </Box>
      <Box className="grid gap-3 p-5">
        <Label>Try a person or a question</Label>
        {speaker && <Link href={search(speaker.name)} className={link}>{speaker.name} →</Link>}
        {topics[0] && <Link href={search(topics[0].name)} className={link}>What are people saying about {topics[0].name}? →</Link>}
        <Link href="/topics?list=trending" className={link}>Browse trending stories →</Link>
      </Box>
    </div>
  );
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { q, source } = parseFilter(sp);
  const voices = await listVoices(["person"]);
  if (!q) return <Page><PageTitle>Search Fiber</PageTitle><SearchIdeas q={null} voices={voices} /></Page>;

  const requested = typeof sp.tab === "string" ? sp.tab : undefined;
  const cursor = typeof sp.after === "string" ? sp.after : null;
  const needle = q.toLowerCase();
  const people = voices.filter((v) => v.name.toLowerCase().includes(needle)).sort((a, b) => b.said - a.said);
  const prefs = await readPrefs();
  const [stories, followed, topics, feed] = await Promise.all([
    listStories({ list: "all", q, cursor: requested === "stories" ? cursor : null, limit: 15 }),
    followedStories(prefs.stories),
    listTopics({ q, limit: 100 }),
    listClaims({ q, source, cursor: requested === "statements" ? cursor : null, limit: 20 }),
  ]);
  const person = people.find((p) => p.name.toLowerCase() === needle);
  const topic = topics.find((t) => t.name.toLowerCase() === needle);
  const has = { Stories: !!stories.stories.length, People: !!people.length, Topics: !!topics.length, Statements: !!feed.claims.length };
  const tab = resultType(requested, has, !!person || !!source);
  const next = tab === "Stories" ? stories.next : tab === "Statements" ? feed.next_cursor : null;
  const here = { q, source };
  if (!Object.values(has).some(Boolean) && !source && !cursor) {
    return <Page q={q}><PageTitle>Search Fiber</PageTitle><SearchIdeas q={q} voices={voices} /></Page>;
  }
  return (
    <Page q={q}>
      <div className="max-w-[1000px] [overflow-wrap:anywhere]">
        <PageTitle>Results for “{q}”</PageTitle>
        {(person || topic) && (
          <section className="mt-4 space-y-2 rounded-xl border border-accent/15 bg-accent-chip px-4 py-3 sm:px-5">
            <Label>{person ? "Person" : "Topic"} · Exact match</Label>
            {person ? <PersonResult person={person} exact /> : topic && <TopicResult topic={topic} exact />}
          </section>
        )}
        <nav aria-label="Search results" className="sticky top-[104px] z-20 mt-2 mb-4 flex flex-wrap gap-x-3 border-b border-line bg-canvas text-[13px] sm:gap-x-5 sm:text-[14px] lg:top-14">
          {RESULTS.map((t) => (
            <Link key={t} href={withParam("/search", here, "tab", t.toLowerCase())} aria-current={tab === t ? "page" : undefined}
              className={`border-b py-3 ${tab === t ? "border-ink text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}>
              {t}
            </Link>
          ))}
        </nav>
        {tab === "Statements" && source && (
          <Link className={`mb-3 inline-block ${link}`} href={withParam("/search", { q }, "tab", "statements")}>
            {SOURCE_GROUP_LABEL[source]} · Clear source ×
          </Link>
        )}
        {tab && !has[tab] ? (
          <Empty>No matching {tab.toLowerCase()} here. <Link className={link} href={search(q)}>See other results</Link></Empty>
        ) : tab === "Stories" ? (
          <StoryRows stories={stories.stories} followed={followed} />
        ) : tab === "Statements" ? (
          <div className="divide-y divide-line rounded-xl border border-line bg-bg">
            {feed.claims.map((claim) => <PersonPost key={claim.id} claim={claim} />)}
          </div>
        ) : (
          <Box className="divide-y divide-line px-4 [&>div]:py-3">
            {tab === "People"
              ? people.map((p) => <PersonResult key={p.id} person={p} />)
              : topics.map((t) => <TopicResult key={t.id} topic={t} />)}
          </Box>
        )}
        {tab && next ? (
          <Link href={withParam("/search", { ...here, tab: tab.toLowerCase() }, "after", next)} className={`mt-4 block ${link}`}>More {tab.toLowerCase()} →</Link>
        ) : tab === "Statements" && has.Statements && <p className="py-5 text-center text-[13px] text-ink-soft">End of matching statements</p>}
      </div>
    </Page>
  );
}
