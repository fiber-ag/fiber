import { parseFilter } from "@/lib/filters";
import { SOURCE_GROUP_LABEL } from "@/lib/sources";
import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Box, Empty, Page, PageTitle, SPLIT, SubTitle } from "@/components/Page";
import { FollowButton, TrackButton } from "@/components/Prefs";
import { StoryRows } from "@/components/StoryRow";
import { ENTITY_TYPE_LABEL } from "@/lib/format";
import { listClaims, listVoices } from "@/lib/claims";
import { listTopics } from "@/lib/people";
import { readPrefs } from "@/lib/prefs-server";
import { followedStories, listStories } from "@/lib/stories";
import type { EntityType } from "@/lib/types";

export const dynamic = "force-dynamic";

/** One search over names and words: stories whose title or summary matches, every claim with the words in it, and people and topics by name. */
export default async function SearchPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { q, source } = parseFilter(await searchParams);
  if (!q) {
    return (
      <Page>
        <PageTitle>Search</PageTitle>
        <p className="mt-2 text-[15px] text-ink-soft">Search stories, people, topics or exact words from the bar above (⌘ K).</p>
      </Page>
    );
  }
  const needle = q.toLowerCase();
  const prefs = await readPrefs();
  const [stories, followed, voices, topics, feed] = await Promise.all([
    listStories({ list: "all", q, limit: 5 }),
    followedStories(prefs.stories),
    listVoices(["person"]),
    listTopics({ q, limit: 6 }),
    listClaims({ q, source }),
  ]);
  const people = voices.filter((v) => v.name.toLowerCase().includes(needle)).sort((a, b) => b.said - a.said).slice(0, 6);
  const query = new URLSearchParams({ q, ...(source && { source }) }).toString();

  return (
    <Page q={q}>
      <PageTitle>Results for “{q}”</PageTitle>
      <div className={`mt-5 ${SPLIT}`}>
        <div className="min-w-0">
          {stories.stories.length > 0 && (
            <section className="mb-8">
              <SubTitle className="mb-3">Stories</SubTitle>
              <StoryRows stories={stories.stories} followed={followed} />
            </section>
          )}
          <SubTitle className="mb-3">Said{source && ` · ${SOURCE_GROUP_LABEL[source]}`}</SubTitle>
          <ClaimFeed
            key={query}
            initial={feed.claims}
            cursor={feed.next_cursor}
            query={query}
            post
            empty={<Empty>No claim says “{q}”.</Empty>}
          />
        </div>
        <aside className="space-y-4">
          <Box className="px-5 pt-4 pb-4">
            <SubTitle>People</SubTitle>
            {people.length ? (
              <ul className="mt-1 divide-y divide-line">
                {people.map((p) => (
                  <li key={p.id} className="flex items-center gap-3 py-2.5 last:pb-0">
                    <Link href={`/people/${encodeURIComponent(p.id)}`} className="group flex min-w-0 flex-1 items-center gap-3">
                      <Avatar name={p.name} image={p.image} className="size-7 text-[10px]" />
                      <span className="truncate text-[14.5px] font-medium text-ink group-hover:underline">{p.name}</span>
                    </Link>
                    <FollowButton id={p.id} name={p.name} size="sm" />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-[14px] text-ink-soft">No one by that name.</p>
            )}
          </Box>
          <Box className="px-5 pt-4 pb-4">
            <SubTitle>Topics</SubTitle>
            {topics.length ? (
              <ul className="mt-1 divide-y divide-line">
                {topics.map((t) => (
                  <li key={t.id} className="flex items-center gap-3 py-2.5 last:pb-0">
                    <Link href={`/topics/${encodeURIComponent(t.id)}`} className="group min-w-0 flex-1">
                      <p className="truncate text-[14.5px] font-medium text-ink group-hover:underline">{t.name}</p>
                      <p className="text-[13px] text-ink-soft">{ENTITY_TYPE_LABEL[t.type as EntityType] ?? t.type} · {t.people} people</p>
                    </Link>
                    <TrackButton id={t.id} name={t.name} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-[14px] text-ink-soft">No topic by that name.</p>
            )}
          </Box>
        </aside>
      </div>
    </Page>
  );
}
