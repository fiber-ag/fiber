import { LiveHero } from "@/components/LiveHero";
import { SignalFeed } from "@/components/SignalFeed";
import { parseFilter } from "@/lib/filters";
import { getMarketTallies, liveStreams } from "@/lib/queries";
import { MarketTallyBar } from "@/components/MarketTags";

export const dynamic = "force-dynamic";

export default async function MonitorPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  const [streams, tallies] = await Promise.all([liveStreams(), getMarketTallies()]);
  return (
    <div className="space-y-8">
      {streams.length > 0 && <LiveHero initial={streams} />}
      <div className="space-y-4">
        <h2 className="text-lg font-semibold">What was said</h2>
        <MarketTallyBar tallies={tallies} />
        <SignalFeed filter={filter} basePath="/" />
      </div>
    </div>
  );
}
