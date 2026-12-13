import Link from "next/link";
import { Empty, Page, PageTabs, PageTitle } from "@/components/Page";
import { FollowButton } from "@/components/Prefs";
import { TalkCard } from "@/components/TalkCard";
import { listClaims } from "@/lib/claims";
import { groupTalks } from "@/lib/posts";
import { readPrefs } from "@/lib/prefs-server";

export const dynamic = "force-dynamic";

/** Talks: recorded talks and streams, each with the quotes taken from it in the order they were said. */
export default async function TalksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const following = (await searchParams).scope === "following";
  const prefs = await readPrefs();
  const scoped = following && prefs.people.length > 0;
  const { claims } = await listClaims({ kind: "talk", limit: 200, ...(scoped && { speakers: prefs.people }) });
  const talks = groupTalks(claims);

  const sample = talks.flatMap((talk) => {
    const speaker = talk.speakers.find((s) => s.entity_id?.startsWith("p:"));
    return speaker ? [{ speaker, talk }] : [];
  })[0];
  return (
    <Page>
      <PageTitle>Talks</PageTitle>
      <PageTabs
        label="Which talks"
        tabs={[
          { href: "/talks", label: "All talks", on: !following },
          { href: "/talks?scope=following", label: "People I follow", on: following },
        ]}
      />
      {following && !prefs.people.length ? (
        <div className="max-w-[960px] space-y-4">
          <Empty>
            You don’t follow anyone yet. <Link href="/people" className="font-medium text-accent hover:underline">Find people</Link>
            {" or "}<Link href="/talks" className="font-medium text-accent hover:underline">browse all recordings</Link>.
          </Empty>
          {sample && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-[15px]">
                <span>Explore a recording that cites <Link className="text-accent hover:underline" href={`/people/${encodeURIComponent(sample.speaker.entity_id!)}`}>{sample.speaker.name}</Link></span>
                <FollowButton id={sample.speaker.entity_id!} name={sample.speaker.name} size="sm" />
              </div>
              <TalkCard talk={{ ...sample.talk, quotes: sample.talk.quotes.filter((q) => q.claim.speakers.includes(sample.speaker)).slice(0, 1) }} />
            </>
          )}
        </div>
      ) : talks.length ? (
        <div className="max-w-[960px] space-y-4">
          {talks.map((t) => (
            <TalkCard key={t.id} talk={t} showSpeaker />
          ))}
        </div>
      ) : (
        <Empty className="max-w-[960px]">No talk quotes on record yet.</Empty>
      )}
    </Page>
  );
}
