import Link from "next/link";
import { formatClock } from "@/lib/format";
import { hitRateLine, videoLink, type HitRate, type PredictionRow, type Verdict } from "@/lib/predictions";
import { Avatar } from "./Avatar";

const OUTCOME: Record<Verdict, { label: string; tone: string }> = {
  true: { label: "Came true", tone: "bg-bull/10 text-bull" },
  false: { label: "Did not come true", tone: "bg-bear/10 text-bear" },
  unresolved: { label: "Could not be settled", tone: "bg-sunk text-ink-soft" },
};

const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

const term = "font-mono text-[11.5px] tracking-[0.06em] text-ink-soft uppercase";

/**
 * One prediction: who said it and their track record, what, the quote with a link to that moment, when it was said,
 * what settles it and how it came out. A speaker is named only when the row counts toward a hit rate; otherwise
 * (unknown speaker or a failed review) it reads "Speaker unknown" and carries no record.
 */
export function PredictionItem({ p, rate, showSpeaker = true }: { p: PredictionRow; rate?: HitRate; showSpeaker?: boolean }) {
  const named = p.counts && p.speaker_id && p.speaker_name ? { id: p.speaker_id, name: p.speaker_name } : null;
  const outcome = p.verdict && OUTCOME[p.verdict];
  return (
    <li className="px-4 py-4 sm:px-5">
      {showSpeaker && (
        <div className="mb-2.5 flex items-center gap-2.5">
          {named && (
            <Link href={`/people/${encodeURIComponent(named.id)}`} className="shrink-0">
              <Avatar name={named.name} image={p.speaker_image} className="size-8 text-[11px]" />
            </Link>
          )}
          <div className="min-w-0">
            {named ? (
              <Link href={`/people/${encodeURIComponent(named.id)}`} className="text-[15px] font-semibold text-ink hover:underline">
                {named.name}
              </Link>
            ) : (
              <p className="text-[15px] font-semibold text-ink-soft">Speaker unknown</p>
            )}
            <p className="text-[13px] text-ink-soft">
              {named && rate ? `Track record: ${hitRateLine(rate)}` : "Not counted toward anyone's track record"}
            </p>
          </div>
        </div>
      )}
      <Link href={`/claims/${p.claim_id}`} className="block text-[16px] leading-snug font-medium tracking-[-0.01em] text-ink hover:underline">
        {p.statement}
      </Link>
      {p.quote && (
        <blockquote className="mt-2.5 border-l-2 border-accent py-0.5 pl-3.5 font-serif text-[16px] leading-[1.45] text-ink">“{p.quote}”</blockquote>
      )}
      <p className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13.5px] text-ink-soft">
        <span>Said {day(p.said_on)}</span>
        {p.video_id && (
          <a href={videoLink(p.video_id, p.t0)} target="_blank" rel="noreferrer" className="min-w-0 font-medium text-accent hover:underline">
            {p.t0 === null ? "Watch" : `Watch at ${formatClock(p.t0)}`}
            {p.video_title ? ` · ${p.video_title}` : ""} ↗
          </a>
        )}
      </p>
      <dl className="mt-3 grid gap-3 rounded-lg bg-surface px-3.5 py-3 text-[14px] sm:grid-cols-2">
        <div>
          <dt className={term}>Target</dt>
          <dd className="mt-1 text-ink">
            {p.target_time ? day(p.target_time) : "No date given"}
            {p.resolves_if && <span className="mt-0.5 block text-[13px] text-ink-soft">Resolves if {p.resolves_if}</span>}
          </dd>
        </div>
        <div>
          <dt className={term}>Outcome</dt>
          <dd className="mt-1">
            {outcome ? (
              <>
                <span className={`inline-block rounded-md px-2 py-0.5 text-[13px] font-medium ${outcome.tone}`}>{outcome.label}</span>
                {p.verdict_reason && <span className="mt-1 block text-[13px] leading-snug text-ink-soft">{p.verdict_reason}</span>}
              </>
            ) : (
              <span className="text-ink">Open, not settled yet</span>
            )}
          </dd>
        </div>
      </dl>
    </li>
  );
}
