import Link from "next/link";
import { notFound } from "next/navigation";
import { EntityHeader } from "@/components/EntityHeader";
import { SignalFeed } from "@/components/SignalFeed";
import { filterParams, parseFilter } from "@/lib/filters";
import { getEntity } from "@/lib/queries";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const TABS = [
  { id: "said", label: "Said" },
  { id: "about", label: "About" },
] as const;

export default async function PersonPage({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const entity = await getEntity(id);
  if (!entity || entity.type !== "person") notFound();
  const sp = await searchParams;
  const filter = parseFilter(sp);
  const tab = sp.tab === "about" ? "about" : "said";
  const basePath = `/people/${encodeURIComponent(id)}`;

  return (
    <div className="space-y-6">
      <EntityHeader entity={entity} />
      <nav className="flex gap-1 border-b border-line">
        {TABS.map((t) => {
          const q = filterParams(filter);
          q.set("tab", t.id);
          return (
            <Link
              key={t.id}
              href={`${basePath}?${q}`}
              scroll={false}
              className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${
                tab === t.id ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"
              }`}
            >
              {t.label}
            </Link>
          );
        })}
      </nav>
      <SignalFeed
        filter={filter}
        scope={tab === "said" ? { speaker: id } : { entity: id }}
        basePath={basePath}
        keep={{ tab }}
      />
    </div>
  );
}
