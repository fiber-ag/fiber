import Link from "next/link";
import { videoLink, type PredictionRow } from "@/lib/predictions";

/**
 * One prediction: who said it, what, the quote with a link to that moment, and what settles it. A speaker is named and
 * linked only when the row counts toward a hit rate; otherwise (unknown speaker or a failed review) it is "speaker unknown".
 */
export function PredictionItem({ p, showSpeaker = true }: { p: PredictionRow; showSpeaker?: boolean }) {
  return (
    <li className="space-y-1.5 px-4 py-3">
      {showSpeaker && (
        <p className="text-[13px] font-medium text-ink-soft">
          {p.counts && p.speaker_id ? (
            <Link href={`/people/${encodeURIComponent(p.speaker_id)}`} className="hover:underline">
              {p.speaker_name}
            </Link>
          ) : (
            "speaker unknown"
          )}
        </p>
      )}
      <p className="text-[15px] leading-snug text-ink">{p.statement}</p>
      {p.quote && <blockquote className="border-l-2 border-line pl-3 text-[14px] leading-snug text-ink-soft">“{p.quote}”</blockquote>}
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink-faint">
        <a href={videoLink(p.video_id, p.t0)} target="_blank" rel="noreferrer" className="text-accent hover:underline">
          Watch at the quote
        </a>
        <span>Target date: {p.target_time ?? "none given"}</span>
        {p.resolves_if && <span>Resolves if: {p.resolves_if}</span>}
        {p.verdict && (
          <span>
            {p.verdict}
            {p.verdict_reason ? `: ${p.verdict_reason}` : ""}
          </span>
        )}
      </p>
    </li>
  );
}
