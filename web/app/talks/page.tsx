import { Empty, Page, PageTitle } from "@/components/Page";
import { TalkCard } from "@/components/TalkCard";
import { listClaims } from "@/lib/claims";
import { groupTalks } from "@/lib/posts";

export const dynamic = "force-dynamic";

/** Talks: recorded talks and streams, each with the quotes taken from it in the order they were said. */
export default async function TalksPage() {
  const { claims } = await listClaims({ kind: "talk", limit: 200 });
  const talks = groupTalks(claims);
  return (
    <Page>
      <PageTitle>Talks</PageTitle>
      {talks.length ? (
        <div className="mt-6 max-w-[960px] space-y-4">
          {talks.map((t) => <TalkCard key={t.id} talk={t} showSpeaker />)}
        </div>
      ) : (
        <Empty className="max-w-[960px]">No talk quotes on record yet.</Empty>
      )}
    </Page>
  );
}
