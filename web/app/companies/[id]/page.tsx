import { notFound } from "next/navigation";
import { EntityChart } from "@/components/EntityChart";
import { EntityHeader } from "@/components/EntityHeader";
import { SignalFeed } from "@/components/SignalFeed";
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
  const [splits, claims] = await Promise.all([
    getTreasurySplits(id),
    // Pins cover the same first page of claims the feed below starts with.
    entity.symbol ? listSignals(filter, { entity: id }) : Promise.resolve([]),
  ]);
  return (
    <div className="space-y-6">
      <EntityHeader entity={entity} />
      {entity.symbol && <EntityChart symbol={entity.symbol} logo={entity.image} claims={claims} />}
      <TreasurySplit splits={splits} />
      <SignalFeed filter={filter} scope={{ entity: id }} basePath={`/companies/${encodeURIComponent(id)}`} />
    </div>
  );
}
