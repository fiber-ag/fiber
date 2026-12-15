import Link from "next/link";
import { Avatar } from "./Avatar";
import { SaveButton } from "./Prefs";
import type { ClaimView } from "@/lib/claims";
import { entityHref, idType, formatAgo, formatClock, withStart } from "@/lib/format";
import { formatLabel, kindLabel, outletsOf, recordingAttribution, speakerOf, talkEvidence, topicsOf } from "@/lib/posts";

const arrow = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" className="size-[12px] shrink-0" aria-hidden>
    <path d="M5 11l6-6M6 5h5v5" />
  </svg>
);

/**
 * One thing a person said, as a post: who and when, what kind of claim and who carried it, the statement, its topics,
 * and the link out. Repeat coverage folds into one post: the first outlet links, the rest open from "+N reports".
 * `about` names the people the surrounding feed is about.
 */
export function PersonPost({ claim: c, about = [], compact = false, saved = false }: { claim: ClaimView; about?: string[]; compact?: boolean; saved?: boolean }) {
  // A claim with several speakers leads with the person selected by the feed.
  const speaker = speakerOf(c, about);
  const outlets = outletsOf(c);
  const talk = talkEvidence(c);
  const topics = topicsOf(c).slice(0, 2);
  const carried = talk
    ? `From ${talk.episode.url.includes("youtube.") ? "a talk" : "a stream"}`
    : outlets.length > 1
      ? "Reported by multiple outlets"
      : outlets[0] && `Reported by ${outlets[0].name}`;
  const review = c.review && { open: "Tracked", true: "Confirmed", false: "Disproved", unresolved: "Inconclusive", overdue: "Deadline passed" }[c.review];
  const person = speaker?.entity_id ? entityHref({ id: speaker.entity_id, type: idType(speaker.entity_id) }) : null;

  return (
    <article className="flex gap-3 px-4 py-4 sm:px-5">
      {compact || talk ? null : person ? (
        <Link href={person} className="shrink-0">
          <Avatar name={speaker!.name} image={speaker!.image} className="size-9 text-[12px]" />
        </Link>
      ) : (
        <Avatar name={speaker?.name ?? outlets[0]?.name ?? "?"} image={speaker?.image ?? null} className="size-9 text-[12px]" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-baseline gap-x-2 text-[15px] leading-5">
              {saved && <span className="rounded bg-accent-chip px-2 py-0.5 text-[12px] font-medium text-accent">{formatLabel(c)}</span>}
              {talk ? (
                <span className="font-medium">{recordingAttribution(c, talk.episode.id).label}</span>
              ) : compact ? (
                <span className="font-medium">{outlets[0]?.name ?? kindLabel(c)}</span>
              ) : person ? (
                <Link href={person} className="font-semibold text-ink hover:underline">{speaker!.name}</Link>
              ) : (
                <span className="font-semibold text-ink">{speaker?.name ?? outlets[0]?.name ?? "Unnamed speaker"}</span>
              )}
              {!talk && !compact && speaker?.headline && <span className="min-w-0 truncate text-[13.5px] text-ink-soft" data-speaker-headline>{speaker.headline}</span>}
              <span className="text-[13.5px] text-ink-faint">·</span>
              <Link href={`/claims/${c.id}`} className="text-[13.5px] text-ink-soft hover:underline">
                <time dateTime={c.first_said_at} title={new Date(c.first_said_at).toUTCString()} suppressHydrationWarning>
                  {formatAgo(c.first_said_at, Date.now())}
                </time>
              </Link>
            </p>
            <p className="mt-0.5 text-[13.5px] leading-5 text-ink-soft">
              {c.kind === "prediction" ? "Reported prediction" : kindLabel(c)}
              {c.kind === "prediction" && <Link href={`/claims/${c.id}`} className="ml-2 text-accent hover:underline">{review ?? "No review scheduled"} →</Link>}
              {carried && (!compact || outlets.length > 1 || talk) && <span className="before:mx-2 before:content-['·']">{carried}</span>}
            </p>
          </div>
          <SaveButton id={c.id} />
        </div>
        <Link href={`/claims/${c.id}`} className="mt-2 mb-3 block text-[15px] leading-[1.55] text-ink hover:text-accent sm:text-[16px]">
          {c.statement}
        </Link>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {topics.map((t) => (
            <Link key={t.id} href={`/topics/${encodeURIComponent(t.id)}`} className="rounded-md bg-canvas px-2 py-[3px] text-[12.5px] text-ink-soft hover:bg-accent-chip hover:text-accent">
              {t.name}
            </Link>
          ))}
          {talk && <a href={talk.episode.url} className="text-[13px] text-accent hover:underline" target="_blank" rel="noreferrer">Full recording ↗</a>}
          <span className="ml-auto flex flex-wrap items-center gap-3">
            {talk ? (
              <a href={talk.t0 === null ? talk.episode.url : withStart(talk.episode.url, talk.t0)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-[13.5px] font-medium text-accent hover:underline">
                {talk.t0 === null ? "Watch" : `Watch at ${formatClock(talk.t0)}`} {arrow}
              </a>
            ) : outlets.length > 1 ? (
              <>
                <a href={outlets[0].url} target="_blank" rel="noreferrer" className="text-[13.5px] font-medium text-accent hover:underline">
                  {outlets[0].name}
                </a>
                <details className="relative">
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13.5px] font-medium text-accent hover:underline [&::-webkit-details-marker]:hidden">
                    + {outlets.length - 1} report{outlets.length === 2 ? "" : "s"} {arrow}
                  </summary>
                  <ul className="absolute right-0 z-10 mt-1.5 min-w-[200px] overflow-hidden rounded-lg border border-line bg-bg py-1">
                    {outlets.slice(1).map((o) => (
                      <li key={o.name}>
                        <a href={o.url} target="_blank" rel="noreferrer" className="flex items-center justify-between gap-3 px-3 py-1.5 text-[14px] text-ink hover:bg-surface">
                          {o.name} {arrow}
                        </a>
                      </li>
                    ))}
                  </ul>
                </details>
              </>
            ) : outlets[0] ? (
              <a href={outlets[0].url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-[13.5px] font-medium text-accent hover:underline">
                Read report {arrow}
              </a>
            ) : null}
          </span>
        </div>
      </div>
    </article>
  );
}
