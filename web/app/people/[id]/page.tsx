import Link from "next/link";
import { notFound } from "next/navigation";
import { EntityAbout, EntityHeader, hasAbout } from "@/components/EntityHeader";
import { ClaimFeed } from "@/components/ClaimFeed";
import { listClaims } from "@/lib/claims";
import { filterParams, parseFilter } from "@/lib/filters";
import { getEntity } from "@/lib/queries";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const TABS = [
  { id: "said", label: "Said by them" },
  { id: "about", label: "About them" },
] as const;

export default async function PersonPage({ params, searchParams }: Props) {
  const id = decodeURIComponent((await params).id);
  const entity = await getEntity(id);
  if (!entity || entity.type !== "person") notFound();
  const sp = await searchParams;
  const filter = parseFilter(sp);
  const tab = sp.tab === "about" ? "about" : "said";
  const basePath = `/people/${encodeURIComponent(id)}`;
  const scope: Record<string, string> = tab === "said" ? { speaker: id } : { entity: id };
  const feed = await listClaims({ ...scope, q: filter.q });
  const query = new URLSearchParams({ ...scope, ...(filter.q && { q: filter.q }) }).toString();

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      <EntityHeader entity={entity} />
      <div className={`grid gap-10 ${hasAbout(entity) ? "lg:grid-cols-[minmax(0,1fr)_280px]" : "max-w-3xl"}`}>
        <div className="min-w-0 space-y-5">
          <nav className="flex gap-1 border-b border-line" aria-label="Claims by or about">
            {TABS.map((t) => {
              const q = filterParams(filter);
              q.set("tab", t.id);
              return (
                <Link
                  key={t.id}
                  href={`${basePath}?${q}`}
                  scroll={false}
                  aria-current={tab === t.id ? "page" : undefined}
                  className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${
                    tab === t.id ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"
                  }`}
                >
                  {t.label}
                </Link>
              );
            })}
          </nav>
          <ClaimFeed key={query} initial={feed.claims} cursor={feed.next_cursor} query={query} />
        </div>
        {hasAbout(entity) && (
          <aside className="order-first lg:order-none">
            <div className="lg:sticky lg:top-[84px]">
              <EntityAbout entity={entity} />
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
