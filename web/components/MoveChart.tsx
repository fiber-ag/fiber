import { chartRuns, type MoveSeries } from "@/lib/move-series";

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 6 });
const stamp = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
const W = 288;
const H = 58;

/** A move's USD price across the story's window as a thin line over a faint area; a price cut off by gaps on both sides is a dot. */
export function MoveChart({ series, name, pct }: { series: MoveSeries; name: string; pct: number }) {
  if (series.points.length < 2) return null;
  const runs = chartRuns(series, W, H);
  const xy = ([x, y]: [number, number]) => `${x.toFixed(1)},${y.toFixed(1)}`;
  const line = runs.map((r) => (r.length > 1 ? `M${r.map(xy).join("L")}` : `M${xy(r[0])}h0.01`)).join("");
  const area = runs.filter((r) => r.length > 1).map((r) => `M${r[0][0].toFixed(1)},${H}L${r.map(xy).join("L")}L${r[r.length - 1][0].toFixed(1)},${H}Z`).join("");
  const color = pct > 0 ? "var(--bull)" : pct < 0 ? "var(--bear)" : "var(--ink-soft)";
  const [first, last] = [series.points[0], series.points[series.points.length - 1]];
  const endpointsOnly = series.points.length === 2;
  const short = series.to - series.from < 86400000;
  const label = (at: number) => short ? new Date(at).toISOString().slice(11, 16) : stamp.format(at).split(",")[0];
  return (
    <figure className="mt-3">
      <svg
        viewBox={`0 -3 ${W} ${H + 6}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${name} in USD from ${stamp.format(series.from)} to ${stamp.format(series.to)}: ${usd(first.price)} to ${usd(last.price)}`}
        className="block h-[62px] w-full overflow-visible"
      >
        {!endpointsOnly && <path d={area} fill={color} fillOpacity={0.08} />}
        <path strokeDasharray={endpointsOnly ? "4 4" : undefined} d={line} fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        {runs.flat().map(([x, y], i) => {
          const point = series.points[i];
          return (
            <circle key={point.at} cx={x} cy={y} r={i === 0 || i === series.points.length - 1 ? 2.6 : 4}
              fill={color} className={i === 0 || i === series.points.length - 1 ? "" : "opacity-0 hover:opacity-100"}>
              <title>{stamp.format(point.at)} UTC · {usd(point.price)}</title>
            </circle>
          );
        })}
      </svg>
      <figcaption className="mt-1 flex justify-between text-xs tabular-nums text-ink-soft">
        {[first, last].map(p => (
          <span key={p.at} className="last:text-right">
            <span className="block font-medium text-ink">{usd(p.price)}</span>
            {label(p.at)}{short && " UTC"}
          </span>
        ))}
      </figcaption>
      {endpointsOnly && <p className="mt-1 text-xs text-ink-soft">Start and end prices only</p>}
    </figure>
  );
}
