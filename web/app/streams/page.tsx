import { StreamFeed } from "@/components/StreamFeed";
import { boxOnline } from "@/lib/stream-feed";
import { PAGE, boxSeen, dbNow, feedPage, feedQuality, feedSources, speakersFor } from "@/lib/streams";

export const dynamic = "force-dynamic";

export default async function StreamsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).source;
  const source = typeof raw === "string" && raw ? raw : null;
  // The clock is read first, so a speaker renamed while the rest loads is sent again by the live route, not missed.
  const since = await dbNow();
  const [turns, sources, seen, quality] = await Promise.all([feedPage(source, null), feedSources(), boxSeen(), feedQuality(source)]);
  const speakers = await speakersFor(turns.map((t) => t.sessionId));
  return (
    <StreamFeed
      key={source ?? "all"}
      initialTurns={turns}
      initialSpeakers={speakers}
      sources={sources}
      source={source}
      since={since}
      box={{ online: boxOnline(seen, Date.now()), seenAt: seen }}
      pageSize={PAGE}
      quality={quality}
    />
  );
}
