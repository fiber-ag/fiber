import { Terminal } from "@/components/Terminal";
import { filterParams, parseFilter } from "@/lib/filters";
import { listSignals, maxSignalId, tokenLogos } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function MonitorPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  // Read the high-water mark first so a claim landing between the two queries is streamed, not lost.
  const afterId = await maxSignalId();
  const [initial, logos] = await Promise.all([listSignals(filter), tokenLogos()]);
  return <Terminal initial={initial} query={filterParams(filter).toString()} afterId={afterId} logos={logos} />;
}
