import { LatestRail } from "@/components/LatestRail";
import { LeadStory, MarketStrip, Section, SideStory } from "@/components/FrontPage";
import { marketBoard } from "@/lib/coingecko";
import { parseFilter } from "@/lib/filters";
import { frontLayout, stripCoins } from "@/lib/front";
import { listSignals, maxSignalId } from "@/lib/queries";
import { SOURCE_GROUPS, SOURCE_GROUP_LABEL } from "@/lib/sources";

export const dynamic = "force-dynamic";

const SECTION_SIZE = 4;

/** The front page: markets up top, the day's top stories, a live rail of the newest claims, then one column per source. */
export default async function FrontPage() {
  const filter = parseFilter({});
  // Read the high-water mark first so a claim landing between the queries is streamed, not lost.
  const afterId = await maxSignalId();
  const [recent, board, ...bySource] = await Promise.all([
    listSignals(filter),
    marketBoard().catch(() => []),
    ...SOURCE_GROUPS.map((source) => listSignals({ ...filter, source })),
  ]);
  const boardBySymbol = new Map(board.map((t) => [t.symbol, t]));
  const { lead, side } = frontLayout(recent, 4);
  const onTop = new Set([lead, ...side].flatMap((s) => (s ? [s.id] : [])));

  return (
    <div className="space-y-8">
      <MarketStrip tickers={stripCoins(board, 12)} />

      {lead ? (
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_300px]">
          <LeadStory signal={lead} board={boardBySymbol} />
          <div className="divide-y divide-line">
            {side.map((s) => (
              <SideStory key={s.id} signal={s} board={boardBySymbol} />
            ))}
          </div>
          <LatestRail initial={recent} afterId={afterId} />
        </div>
      ) : (
        <p className="py-16 text-center text-ink-soft">No claims yet.</p>
      )}

      <div className="grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
        {SOURCE_GROUPS.map((source, i) => (
          <Section
            key={source}
            title={SOURCE_GROUP_LABEL[source]}
            href={`/claims?source=${source}`}
            claims={bySource[i].filter((s) => !onTop.has(s.id)).slice(0, SECTION_SIZE)}
            board={boardBySymbol}
          />
        ))}
      </div>
    </div>
  );
}
