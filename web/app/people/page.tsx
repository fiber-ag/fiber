import { EntityCard } from "@/components/EntityCard";
import { listEntities } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function PeoplePage() {
  const people = await listEntities(["person"]);
  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">Power Entities</h1>
      {people.length === 0 && <p className="text-ink-soft">No person has a signal yet.</p>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {people.map((e) => (
          <EntityCard key={e.id} entity={e} />
        ))}
      </div>
    </div>
  );
}
