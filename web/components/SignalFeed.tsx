import { FilterBar } from "./FilterBar";
import { LiveFeed } from "./LiveFeed";
import { filterParams, type Filter } from "@/lib/filters";
import { PAGE_SIZE, listSignals, maxSignalId, type Scope } from "@/lib/queries";

type Props = { filter: Filter; scope?: Scope; basePath: string; keep?: Record<string, string>; children?: React.ReactNode };

/** `children` sit between the filter bar and the feed (the home page's topic and speaker panels). */
export async function SignalFeed({ filter, scope = {}, basePath, keep, children }: Props) {
  // Read the high-water mark first so a signal landing between the two queries is streamed, not lost.
  const afterId = await maxSignalId();
  const initial = await listSignals(filter, scope);
  const query = filterParams(filter);
  for (const k of ["entity", "speaker", "voice"] as const) {
    const v = scope[k];
    if (v) query.set(k, v);
  }

  return (
    <section className="space-y-4">
      <FilterBar filter={filter} basePath={basePath} keep={keep} />
      {children}
      <LiveFeed key={query.toString()} initial={initial} query={query.toString()} pageSize={PAGE_SIZE} afterId={afterId} />
    </section>
  );
}
