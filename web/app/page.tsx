import Link from "next/link";
import { LiveHero } from "@/components/LiveHero";
import { Panels } from "@/components/Panels";
import { SignalFeed } from "@/components/SignalFeed";
import { filterParams, parseFilter } from "@/lib/filters";
import { PANEL_WINDOWS, getEntity, getMarketTallies, liveStreams, panels, type PanelWindow, type Scope } from "@/lib/queries";
import { MarketTallyBar } from "@/components/MarketTags";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || null;
const PICKS = ["entity", "speaker", "voice"] as const;
type Pick = (typeof PICKS)[number];

export default async function MonitorPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const filter = parseFilter(sp);
  // One panel pick at a time: a topic (entity), a registry speaker, or a named stream voice.
  const picked = PICKS.map((k) => [k, one(sp[k])] as const).find(([, v]) => v) ?? null;
  const scope: Scope = picked ? { [picked[0]]: picked[1] } : {};
  const w = PANEL_WINDOWS.find((x) => String(x) === one(sp.window)) ?? 7;

  const [streams, data, pickedName, tallies] = await Promise.all([
    liveStreams(),
    panels(filter, scope, w),
    picked && picked[0] !== "voice" ? getEntity(picked[1]!).then((e) => e?.name ?? picked[1]) : Promise.resolve(picked?.[1] ?? null),
    getMarketTallies(),
  ]);

  const href = (pick: [Pick, string] | null, window: PanelWindow) => {
    const p = filterParams(filter);
    if (pick) p.set(pick[0], pick[1]);
    if (window !== 7) p.set("window", String(window));
    const q = p.toString();
    return q ? `/?${q}` : "/";
  };
  const current: [Pick, string] | null = picked ? [picked[0], picked[1]!] : null;
  const keep: Record<string, string> = {};
  if (current) keep[current[0]] = current[1];
  if (w !== 7) keep.window = String(w);

  return (
    <div className="space-y-8">
      {streams.length > 0 && <LiveHero initial={streams} />}
      <div className="space-y-4">
        <h2 className="text-lg font-semibold">What was said</h2>
        <MarketTallyBar tallies={tallies} />
        <SignalFeed filter={filter} scope={scope} basePath="/" keep={keep}>
          <Panels
            data={data}
            window={w}
            windowHref={(x) => href(current, x)}
            pick={(param, value) => {
              const on = current?.[0] === param && current[1] === value;
              return { href: href(on ? null : [param, value], w), on };
            }}
          />
          {current && (
            <div className="flex items-center gap-2 text-sm">
              <span className="text-ink-faint">{current[0] === "entity" ? "About" : "Said by"}</span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-accent bg-accent-chip py-0.5 pr-1 pl-3 font-medium text-accent" data-pick>
                {pickedName}
                <Link
                  href={href(null, w)}
                  scroll={false}
                  aria-label={`Clear ${pickedName}`}
                  className="grid size-5 place-items-center rounded-full hover:bg-accent hover:text-bg"
                >
                  ×
                </Link>
              </span>
            </div>
          )}
        </SignalFeed>
      </div>
    </div>
  );
}
