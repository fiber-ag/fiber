import { Directory, EntityRow } from "@/components/EntityRow";
import { listEntities } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function PeoplePage() {
  const people = await listEntities(["person"]);
  return (
    <Directory title="People" intro={`${people.length} people who made or were named in claims, most recent first.`}>
      {people.length === 0 && <li className="py-12 text-center text-ink-soft">No person has a claim yet.</li>}
      {people.map((e) => (
        <EntityRow key={e.id} entity={e} />
      ))}
    </Directory>
  );
}
