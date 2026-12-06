import Link from "next/link";
import { ClaimFeed } from "@/components/ClaimFeed";
import { listClaims } from "@/lib/claims";
import { filterParams, parseFilter } from "@/lib/filters";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** Every claim, newest first, as a reading feed; the front page's sections link here with a source picked. */
export default async function ClaimsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const feed = await listClaims({ source: filter.source, q: filter.q });
  const query = new URLSearchParams({ ...(filter.source && { source: filter.source }), ...(filter.q && { q: filter.q }) }).toString();
  const tabs = [{ source: null, label: "All" }, ...SOURCE_GROUPS.map((source) => ({ source, label: SOURCE_GROUP_LABEL[source] }))];
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div>
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">All claims</h1>
        <p className="mt-1 text-[13px] text-ink-faint">Every live claim the agent pipeline resolved, newest first.</p>
      </div>
      <nav className="flex gap-1 overflow-x-auto border-b border-line [scrollbar-width:none]" aria-label="Source">
        {tabs.map((t) => {
          const q = filterParams({ ...filter, source: t.source });
          const on = filter.source === t.source;
          return (
            <Link
              key={t.label}
              href={q.size ? `/claims?${q}` : "/claims"}
              aria-current={on ? "page" : undefined}
              className={`-mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium ${on ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
            >
              {t.label}
            </Link>
          );
        })}
      </nav>
      <ClaimFeed key={query} initial={feed.claims} cursor={feed.next_cursor} query={query} />
    </div>
  );
}
