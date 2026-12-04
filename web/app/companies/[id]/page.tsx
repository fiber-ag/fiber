import { notFound } from "next/navigation";
import { EntityHeader } from "@/components/EntityHeader";
import { SignalFeed } from "@/components/SignalFeed";
import { parseFilter } from "@/lib/filters";
import { getEntity } from "@/lib/queries";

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
  return (
    <div className="space-y-6">
      <EntityHeader entity={entity} />
      <SignalFeed filter={filter} scope={{ entity: id }} basePath={`/companies/${encodeURIComponent(id)}`} />
    </div>
  );
}
