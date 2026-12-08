import type { ClaimView } from "@/lib/claims";
import { formatAgo, sourceName } from "@/lib/format";

const STANCE_DOT: Record<string, string> = { bullish: "bg-bull", bearish: "bg-bear", neutral: "bg-ink-faint" };

/**
 * The newest claims as a changelog in the margin: a dot on a thin rule per claim, its source as a small tag, when it
 * was said, and the statement. The newest dot is filled; older ones are hollow.
 */
export function ClaimTimeline({ claims }: { claims: ClaimView[] }) {
  if (!claims.length) return null;
  const now = Date.now();
  return (
    <section className="px-6 py-5">
      <h2 className="pb-3 text-[15px] text-ink">Latest claims</h2>
      <ol className="relative space-y-4 before:absolute before:top-2 before:bottom-2 before:left-[3.5px] before:w-px before:bg-line">
        {claims.map((c, i) => {
          const ep = c.evidence[0]?.episode;
          const source = ep && sourceName(ep.source_id, ep.url);
          return (
            <li key={c.id} className="relative pl-5">
              <span
                className={`absolute top-[7px] left-0 size-2 rounded-full border ${
                  i === 0 ? `border-transparent ${STANCE_DOT[c.stance?.value ?? "neutral"]}` : "border-ink-faint bg-bg"
                }`}
                aria-hidden
              />
              <div className="flex items-center justify-between gap-2">
                {source && <span className="truncate rounded-[3px] border border-line px-1.5 py-px text-[11.5px] text-ink-soft">{source}</span>}
                <time dateTime={c.first_said_at} className="shrink-0 text-[12px] text-ink-faint" suppressHydrationWarning>
                  {formatAgo(c.first_said_at, now)}
                </time>
              </div>
              <p className="mt-1 line-clamp-3 text-[13.5px] leading-snug text-ink-soft">{c.statement}</p>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
