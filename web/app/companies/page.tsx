import Link from "next/link";
import { Directory, EntityRow } from "@/components/EntityRow";
import { listEntities } from "@/lib/queries";

export const dynamic = "force-dynamic";

const TABS = [
  { id: null, label: "All" },
  { id: "asset", label: "Coins" },
  { id: "org", label: "Organizations" },
] as const;

export default async function EntitiesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const type = (await searchParams).type;
  const tab = TABS.find((t) => t.id === type) ?? TABS[0];
  const all = await listEntities(["org", "asset"]);
  const shown = tab.id ? all.filter((e) => e.type === tab.id) : all;

  return (
    <Directory
      title="Entities"
      intro={`${shown.length} companies, coins and institutions with claims, most recent first.`}
      tabs={
        <nav className="flex gap-1 border-b border-line" aria-label="Entity type">
          {TABS.map((t) => (
            <Link
              key={t.label}
              href={t.id ? `/companies?type=${t.id}` : "/companies"}
              aria-current={t === tab ? "page" : undefined}
              className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${t === tab ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
            >
              {t.label}
              <span className="ml-1.5 text-ink-faint tabular-nums">{t.id ? all.filter((e) => e.type === t.id).length : all.length}</span>
            </Link>
          ))}
        </nav>
      }
    >
      {shown.length === 0 && <li className="py-12 text-center text-ink-soft">Nothing here has a claim yet.</li>}
      {shown.map((e) => (
        <EntityRow key={e.id} entity={e} />
      ))}
    </Directory>
  );
}
