import Link from "next/link";
import { formatClock } from "@/lib/format";
import { hitRateLine, videoLink, type HitRate, type PredictionRow, type Verdict } from "@/lib/predictions";
import { Avatar } from "./Avatar";

const OUTCOME: Record<Verdict, { label: string; tone: string }> = {
  true: { label: "Came true", tone: "bg-bull/10 text-bull" },
  false: { label: "Did not come true", tone: "bg-bear/10 text-bear" },
  unresolved: { label: "Inconclusive", tone: "bg-sunk text-ink-soft" },
};

const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function PredictionItem({ p, rate, outlet, showSpeaker = true }: { p: PredictionRow; outlet?: string | null; rate?: HitRate; showSpeaker?: boolean }) {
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
              <p className="text-[15px] font-semibold text-ink-soft">{outlet ? `Source · ${outlet}` : "Speaker unverified"}</p>
            )}
            <p className="text-[13px] text-ink-soft">
              {named && rate ? `${hitRateLine(rate)}` : outlet ? "Speaker unverified · Excluded from individual records" : "Excluded from individual records"}
            </p>
          </div>
        </div>
      )}
      <Link href={`/claims/${p.claim_id}`} className="block text-[16px] leading-snug font-medium tracking-[-0.01em] text-ink hover:underline">
        {p.statement}
      </Link>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink-soft">
        <span className={`rounded-md px-2 py-0.5 font-medium ${outcome?.tone ?? "bg-accent-chip text-accent"}`}>
          {outcome?.label ?? (p.target_time && p.target_time < new Date().toISOString().slice(0, 10) ? "Unchecked" : "Open")}
        </span>
        <span>{p.target_time ? `Target · ${p.time_estimated ? "about " : ""}${day(p.target_time)}` : "No deadline"}</span>
        <span>{{ video: "Recording", x: "X post", article: "Article" }[p.source_kind]}</span>
      </div>
      {p.verdict_reason && <p className="mt-2 line-clamp-2 text-sm text-ink-soft [&:has(+details[open])]:hidden">{p.verdict_reason}</p>}
      <details className="mt-2 text-[14px]">
        <summary className="cursor-pointer font-medium text-accent">Evidence and review</summary>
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
        {p.resolves_if && <p className="mt-2 text-ink-soft">Review criterion · {p.resolves_if}</p>}
        {p.verdict_reason && <p className="mt-2 text-ink-soft">{p.verdict_reason}</p>}
        <Link className="mt-2 inline-block text-accent hover:underline" href={`/claims/${p.claim_id}`}>View original sources →</Link>
      </details>
    </li>
  );
}
