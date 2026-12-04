import { FilterBar } from "./FilterBar";
import { LiveFeed } from "./LiveFeed";
import { filterParams, type Filter } from "@/lib/filters";
import { PAGE_SIZE, listSignals, maxSignalId, type Scope } from "@/lib/queries";

type Props = { filter: Filter; scope?: Scope; basePath: string; keep?: Record<string, string> };

export async function SignalFeed({ filter, scope = {}, basePath, keep }: Props) {
  // Read the high-water mark first so a signal landing between the two queries is streamed, not lost.
  const afterId = await maxSignalId();
  const initial = await listSignals(filter, scope);
  const query = filterParams(filter);
  if (scope.entity) query.set("entity", scope.entity);
  if (scope.speaker) query.set("speaker", scope.speaker);

  return (
    <section className="space-y-4">
      <FilterBar filter={filter} basePath={basePath} keep={keep} />
      <LiveFeed key={query.toString()} initial={initial} query={query.toString()} pageSize={PAGE_SIZE} afterId={afterId} />
    </section>
  );
}
