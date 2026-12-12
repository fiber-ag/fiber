import { parseFilter } from "@/lib/filters";
import { SOURCE_GROUP_LABEL } from "@/lib/sources";
import Link from "next/link";
import { Avatar } from "@/components/Avatar";
import { ClaimFeed } from "@/components/ClaimFeed";
import { Box, Page, PageTitle } from "@/components/Page";
import { FollowButton, TrackButton } from "@/components/Prefs";
import { ENTITY_TYPE_LABEL } from "@/lib/format";
import { listClaims, listVoices } from "@/lib/claims";
import { listTopics } from "@/lib/people";
import type { EntityType } from "@/lib/types";

export const dynamic = "force-dynamic";

/** One search over names and words: people and topics whose name matches, then every claim with the words in it. */
export default async function SearchPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { q, source } = parseFilter(await searchParams);
  if (!q) {
    return (
      <Page>
        <PageTitle>Search</PageTitle>
        <p className="mt-3 text-[17px] text-ink-soft">Search people, topics or exact words from the bar above (⌘ K).</p>
      </Page>
    );
  }
  const needle = q.toLowerCase();
  const [voices, topics, feed] = await Promise.all([listVoices(["person"]), listTopics({ q, limit: 6 }), listClaims({ q, source })]);
  const people = voices.filter((v) => v.name.toLowerCase().includes(needle)).sort((a, b) => b.said - a.said).slice(0, 6);
  const query = new URLSearchParams({ q, ...(source && { source }) }).toString();

  return (
    <Page q={q}>
      <PageTitle>Results for “{q}”</PageTitle>
      <div className="mt-7 grid gap-[26px] lg:grid-cols-[minmax(0,1fr)_316px]">
        <div className="min-w-0">
          <h2 className="mb-4 text-[21px] font-semibold tracking-[-0.03em] text-ink">Said{source && ` · ${SOURCE_GROUP_LABEL[source]}`}</h2>
          <ClaimFeed
            key={query}
            initial={feed.claims}
            cursor={feed.next_cursor}
            query={query}
            post
            empty={<p className="rounded-[16px] border border-line bg-bg px-6 py-14 text-center text-[16px] text-ink-soft">No claim says “{q}”.</p>}
          />
        </div>
        <aside className="space-y-5">
          <Box className="px-[25px] pt-[25px] pb-5">
            <h2 className="text-[21px] font-semibold tracking-[-0.03em] text-ink">People</h2>
            {people.length ? (
              <ul className="mt-1 divide-y divide-line">
                {people.map((p) => (
                  <li key={p.id} className="flex items-center gap-3 py-3.5 last:pb-0">
                    <Link href={`/people/${encodeURIComponent(p.id)}`} className="group flex min-w-0 flex-1 items-center gap-3">
                      <Avatar name={p.name} image={p.image} className="size-9 text-[12px]" />
                      <span className="truncate text-[16px] font-semibold text-ink group-hover:underline">{p.name}</span>
                    </Link>
                    <FollowButton id={p.id} name={p.name} size="sm" />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-[15px] text-ink-soft">No one by that name.</p>
            )}
          </Box>
          <Box className="px-[25px] pt-[25px] pb-5">
            <h2 className="text-[21px] font-semibold tracking-[-0.03em] text-ink">Topics</h2>
            {topics.length ? (
              <ul className="mt-1 divide-y divide-line">
                {topics.map((t) => (
                  <li key={t.id} className="flex items-center gap-3 py-3.5 last:pb-0">
                    <Link href={`/topics/${encodeURIComponent(t.id)}`} className="group min-w-0 flex-1">
                      <p className="truncate text-[16px] font-semibold text-ink group-hover:underline">{t.name}</p>
                      <p className="text-[14px] text-ink-soft">{ENTITY_TYPE_LABEL[t.type as EntityType] ?? t.type} · {t.people} people</p>
                    </Link>
                    <TrackButton id={t.id} name={t.name} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-[15px] text-ink-soft">No topic by that name.</p>
            )}
          </Box>
        </aside>
      </div>
    </Page>
  );
}
