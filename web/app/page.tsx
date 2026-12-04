import { SignalFeed } from "@/components/SignalFeed";
import { parseFilter } from "@/lib/filters";

export const dynamic = "force-dynamic";

export default async function MonitorPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  return (
    <div className="space-y-6">
      <h2 className="text-lg font-semibold">What was said</h2>
      <SignalFeed filter={filter} basePath="/" />
    </div>
  );
}
