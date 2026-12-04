import { EntityCard } from "@/components/EntityCard";
import { listEntities } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function CompaniesPage() {
  const entities = await listEntities(["org", "asset"]);
  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">Companies and coins</h1>
      {entities.length === 0 && <p className="text-ink-soft">No company or asset has a signal yet.</p>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {entities.map((e) => (
          <EntityCard key={e.id} entity={e} />
        ))}
      </div>
    </div>
  );
}
