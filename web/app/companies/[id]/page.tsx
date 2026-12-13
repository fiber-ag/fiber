import Link from "next/link";
import { Page, PageTabs, SubTitle } from "@/components/Page";
import { notFound } from "next/navigation";
import { EntityChart } from "@/components/EntityChart";
import { EntityAbout, EntityHeader, hasAbout } from "@/components/EntityHeader";
import { ClaimFeed } from "@/components/ClaimFeed";
import { listClaims } from "@/lib/claims";
import { parseFilter } from "@/lib/filters";
import { getEntity, listSignals } from "@/lib/queries";
import { getTreasurySplits } from "@/lib/treasury";
import { TreasurySplit } from "@/components/TreasurySplit";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function CompanyPage({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const entity = await getEntity(id);
  if (!entity || entity.type === "person") notFound();
  const filter = parseFilter(await searchParams);
  const [splits, claims, feed] = await Promise.all([
    getTreasurySplits(id),
    // Pins cover the same first page of claims the feed below starts with.
    entity.symbol ? listSignals(filter, { entity: id }) : Promise.resolve([]),
    listClaims({ entity: id }),
  ]);
  const topic = `/topics/${encodeURIComponent(entity.id)}`;
  return (
    <Page>
    <div className="mx-auto max-w-[1360px] space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <EntityHeader entity={entity} />
        <Link href="/companies" className="text-sm text-accent hover:underline">All markets →</Link>
      </div>
      <PageTabs label="Asset views" tabs={[
        { label: "Market", href: `/companies/${encodeURIComponent(entity.id)}`, on: true },
        { label: "Discussion", href: topic, on: false },
        { label: "Talks", href: `${topic}?tab=talks`, on: false },
      ]} />
      {entity.symbol && <EntityChart symbol={entity.symbol} logo={entity.image} claims={claims} />}
      {/* A reading column for claims, with the profile in a narrow column beside it. */}
      <div className={`grid gap-10 ${hasAbout(entity) ? "lg:grid-cols-[minmax(0,1fr)_280px]" : "max-w-3xl"}`}>
        <div className="min-w-0 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SubTitle>What people are saying</SubTitle>
            <Link href={topic} className="text-sm font-medium text-accent hover:underline">Compare people →</Link>
          </div>
          <TreasurySplit splits={splits} />
          <ClaimFeed initial={feed.claims} cursor={feed.next_cursor} query={new URLSearchParams({ entity: id }).toString()} />
        </div>
        {hasAbout(entity) && (
          <aside className="min-w-0">
            <div className="lg:sticky lg:top-6">
              <EntityAbout entity={entity} />
            </div>
          </aside>
        )}
      </div>
    </div>
    </Page>
  );
}
