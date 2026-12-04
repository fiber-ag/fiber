import Link from "next/link";
import { SignalFeed } from "@/components/SignalFeed";
import { filterParams, parseFilter } from "@/lib/filters";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** Every claim, newest first, as a reading feed; the front page's sections link here with a source picked. */
export default async function ClaimsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const tabs = [{ source: null, label: "All" }, ...SOURCE_GROUPS.map((source) => ({ source, label: SOURCE_GROUP_LABEL[source] }))];
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div>
        <h1 className="font-display text-[22px] font-medium tracking-tight">All claims</h1>
        <p className="mt-1 text-[13px] text-ink-faint">Every claim Fiber extracted, newest first, live.</p>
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
      <SignalFeed filter={filter} basePath="/claims" />
    </div>
  );
}
