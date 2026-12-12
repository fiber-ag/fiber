import Link from "next/link";
import { Empty, Page, PageTabs, PageTitle } from "@/components/Page";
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

  return (
    <Page>
      <PageTitle>Talks</PageTitle>
      <PageTabs
        label="Which talks"
        tabs={[
          { href: "/talks", label: "All talks", on: !following },
          { href: "/talks?scope=following", label: "From people you follow", on: following },
        ]}
      />
      {following && !prefs.people.length ? (
        <Empty className="max-w-[960px]">
          You don’t follow anyone yet. <Link href="/people" className="font-medium text-accent hover:underline">Find people to follow</Link>
        </Empty>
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
