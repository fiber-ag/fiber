import Link from "next/link";
import { Avatar } from "./Avatar";
import { SaveButton } from "./Prefs";
import type { ClaimView } from "@/lib/claims";
import { entityHref, idType, formatAgo, formatClock, withStart } from "@/lib/format";
import { kindLabel, outletsOf, talkEvidence, topicsOf } from "@/lib/posts";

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
export function PersonPost({ claim: c, about = [] }: { claim: ClaimView; about?: string[] }) {
  // A claim several people voice leads with the one this feed follows.
  const speaker = c.speakers.find((s) => s.entity_id && about.includes(s.entity_id)) ?? c.speakers[0];
  const outlets = outletsOf(c);
  const talk = talkEvidence(c);
  const topics = topicsOf(c).slice(0, 2);
  const carried = talk
    ? `From ${talk.episode.url.includes("youtube.") ? "a talk" : "a stream"}`
    : outlets.length > 1
      ? "Reported by multiple outlets"
      : outlets[0] && `Reported by ${outlets[0].name}`;
  const person = speaker?.entity_id ? entityHref({ id: speaker.entity_id, type: idType(speaker.entity_id) }) : null;

  return (
    <article className="flex gap-4 px-5 py-6 sm:px-[26px]">
      {person ? (
        <Link href={person} className="shrink-0">
          <Avatar name={speaker!.name} image={speaker!.image} className="size-[49px] text-[15px]" />
        </Link>
      ) : (
        <Avatar name={speaker?.name ?? outlets[0]?.name ?? "?"} image={speaker?.image ?? null} className="size-[49px] text-[15px]" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-baseline gap-x-2.5 text-[18px] leading-6">
              {person ? (
                <Link href={person} className="font-semibold text-ink hover:underline">{speaker!.name}</Link>
              ) : (
                <span className="font-semibold text-ink">{speaker?.name ?? outlets[0]?.name ?? "Unnamed speaker"}</span>
              )}
              <span className="text-[15px] text-ink-soft">·</span>
              <Link href={`/claims/${c.id}`} className="text-[15px] text-ink-soft hover:underline">
                <time dateTime={c.first_said_at} title={new Date(c.first_said_at).toUTCString()} suppressHydrationWarning>
                  {formatAgo(c.first_said_at, Date.now())}
                </time>
              </Link>
            </p>
            <p className="mt-0.5 text-[15px] leading-6 text-ink-soft">
              {kindLabel(c)}
              {carried && <span className="before:mx-2.5 before:content-['·']">{carried}</span>}
            </p>
          </div>
          <SaveButton id={c.id} />
        </div>
        <Link href={`/claims/${c.id}`} className="mt-2.5 mb-4 block text-[17px] leading-[1.48] text-ink hover:text-accent sm:text-[19px]">
          {c.statement}
        </Link>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {topics.map((t) => (
            <Link key={t.id} href={`/topics/${encodeURIComponent(t.id)}`} className="rounded-[7px] bg-canvas px-[11px] py-[6px] text-[14px] text-ink-soft hover:bg-accent-chip hover:text-accent">
              {t.name}
            </Link>
          ))}
          <span className="ml-auto flex items-center gap-3">
            {talk ? (
              <a href={talk.t0 === null ? talk.episode.url : withStart(talk.episode.url, talk.t0)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 text-[15px] font-medium text-accent hover:underline">
                {talk.t0 === null ? "Watch" : `Watch at ${formatClock(talk.t0)}`} {arrow}
              </a>
            ) : outlets.length > 1 ? (
              <>
                <a href={outlets[0].url} target="_blank" rel="noreferrer" className="text-[15px] font-medium text-accent hover:underline">
                  {outlets[0].name}
                </a>
                <details className="relative">
                  <summary className="flex cursor-pointer list-none items-center gap-2 text-[15px] font-medium text-accent hover:underline [&::-webkit-details-marker]:hidden">
                    + {outlets.length - 1} report{outlets.length === 2 ? "" : "s"} {arrow}
                  </summary>
                  <ul className="absolute right-0 z-10 mt-2 min-w-[200px] overflow-hidden rounded-[10px] border border-line bg-bg py-1">
                    {outlets.slice(1).map((o) => (
                      <li key={o.name}>
                        <a href={o.url} target="_blank" rel="noreferrer" className="flex items-center justify-between gap-3 px-4 py-2 text-[14.5px] text-ink hover:bg-surface">
                          {o.name} {arrow}
                        </a>
                      </li>
                    ))}
                  </ul>
                </details>
              </>
            ) : outlets[0] ? (
              <a href={outlets[0].url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 text-[15px] font-medium text-accent hover:underline">
                Read report {arrow}
              </a>
            ) : null}
          </span>
        </div>
      </div>
    </article>
  );
}
